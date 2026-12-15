import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import processQueue from '@adobe/helix-shared-process-queue';
import { readDump } from './dump.js';
import { classifyHlx6 } from './classify.js';
import {
  applyDevVars, createClient, createMigrationClient, getObject, listSharded, putObject,
} from './storage.js';
import { createScope, SOURCE_BUS } from './scope.js';
import { createAwsAuth } from './aws-auth.js';
import { readOnlyClient, readOnlyFetch } from './production-dry-run.js';
import { mediaHash } from './media.js';
import { createMigrationLog } from './migration-log.js';
import {
  applyRestore, imageTokens, mediaName, planRestore, verifyRestore,
} from './image-url-restore.js';

const ROLE_ARN = 'arn:aws:iam::118435662149:role/da-hlx6-migration';
const SITE = /^[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62}$/;
const KINDS = ['doc', 'trash', 'version'];
const PRESERVED_HEADERS = ['ContentType', 'ContentEncoding', 'CacheControl', 'ContentDisposition', 'ContentLanguage'];
const USAGE = `Usage:
  node bin/restore-image-urls.js <org/site> --source-dump <dir> --migration-report <file> --prefix <url> [options]
  node bin/restore-image-urls.js <org/site> --plan <plan.json> -x [--path <rel>]... [--limit n]
  node bin/restore-image-urls.js <org/site> --rollback <backup-dir> -x

Restores original image URLs (starting with --prefix) that the migration replaced with
media bus references, in HTML stored in helix-source-bus. Dry-run by default.

Options:
      --source            DA source org/site of the migration (default: same as target)
      --source-dump       complete source snapshot used by the migration
      --migration-report  JSON report of the migration run
      --prefix            original URL prefix to restore (repeatable)
      --fetch-missing     map URLs only used on edited objects by downloading and hashing them
      --resolved          second pass: JSON {mediaBaseName: {url, evidence: 'src'|'hash'}} (or a URL
                          string, treated as 'src') from independent evidence; 'hash' is only used on
                          objects whose DA source was checked;
                          restores any remaining media reference listed there (not ones the DA
                          source itself used as media)
      --resolved-objects  second pass with per-object evidence: JSON {objectKey: {mediaBaseName: url}};
                          only listed objects and media are changed (exclusive with --resolved)
      --kinds             doc,trash,version (default: all)
      --path              only this site path, e.g. /en/bio/alan-dewar.html (repeatable; versions
                          match their doc-path-hint)
      --limit             at most n objects
      --plan              dry-run plan to execute
  -x, --execute           write; requires --plan or --rollback
      --rollback          backup directory of a previous execution or rollback to restore
                          (with --path: only those objects)
      --concurrency       parallel objects (default: 16 dry run, 4 execute)
  -e, --env-file          (default: .dev.vars)
  -o, --out               new JSON report path
  -h, --help`;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function readStored(client, key) {
  const response = await client.send(new GetObjectCommand({ Bucket: SOURCE_BUS, Key: key }));
  const raw = Buffer.from(await response.Body.transformToByteArray());
  const decoded = response.ContentEncoding === 'gzip' ? gunzipSync(raw) : raw;
  const html = decoded.toString('utf8');
  return {
    raw,
    html,
    // Bodies that are not valid UTF-8 would change when re-encoded; never rewrite them.
    utf8Safe: Buffer.from(html, 'utf8').equals(decoded),
    sha: sha256(decoded),
    etag: response.ETag,
    versionId: response.VersionId,
    lastModified: response.LastModified?.toISOString(),
    metadata: response.Metadata || {},
    headers: Object.fromEntries(PRESERVED_HEADERS.map((name) => [name, response[name]])
      .filter(([, value]) => value !== undefined)),
  };
}

/**
 * Media files a DA source references through non-original URLs: media URLs (the hash is in the
 * name, e.g. another site's `.../media_1ab.svg`) and same-site DA images (hashed from the
 * snapshot). The second pass never converts these. Other images whose bytes are unknown are
 * reported, so the object goes to review instead of being guessed.
 */
function sourceProtection(sourceHtml, { prefixes, source, byKey }) {
  const protectedMedia = new Set();
  const unverifiable = [];
  const daOrigin = `https://content.da.live/${source}/`;
  imageTokens(sourceHtml).forEach(({ url }) => {
    if (prefixes.some((prefix) => url.startsWith(prefix))) return;
    const media = url.match(/media_[0-9a-f]{20,}/)?.[0];
    if (media) {
      protectedMedia.add(media);
      return;
    }
    let path;
    if (url.startsWith(daOrigin)) path = new URL(url).pathname.slice(`/${source}`.length);
    else if (url.startsWith('/') && !url.startsWith('//')) path = url.split(/[?#]/)[0];
    const entry = path && byKey.get(`${source}${decodeURIComponent(path)}`);
    if (entry?.body) protectedMedia.add(`media_${mediaHash(entry.body)}`);
    else if (url) unverifiable.push(url);
  });
  return { protectedMedia, unverifiable };
}

/**
 * Second-pass map for one object: evidence `hash` (unique hash match) is only used when the
 * object's DA source was checked for non-original copies; evidence `src` (media bus record of
 * the original URL) is used everywhere. Protected media are never converted.
 */
function objectMediaMap(mediaToUrl, { hasSource, protectedMedia = [] }) {
  return new Map(Object.entries(mediaToUrl)
    .filter(([media, { evidence }]) => !protectedMedia.includes(media) && (hasSource || evidence !== 'hash'))
    .map(([media, { url }]) => [media, url]));
}

function restoreMode(state) {
  if (state === 'mapped') return 'mapped';
  return state === 'untouched' ? 'positional' : 'local';
}

/**
 * DA source of a stored object: the same path for documents and trash; for versions, the DA
 * version (migrated) or, for versions HLX6 created after the migration, the document's source.
 */
function findSource(index, { kind, rel, metadata }) {
  if (kind !== 'version') return { entry: index.byKey.get(rel) };
  const migrated = index.versions.get(metadata['da-version-id']);
  if (migrated) return { entry: migrated };
  const hint = metadata['doc-path-hint'];
  return hint ? { entry: index.byKey.get(hint), native: true } : {};
}

function matchesPath(entry, paths) {
  if (!paths.length) return true;
  return paths.includes(entry.rel) || paths.includes(entry.docPath);
}

function sourceIndex(entries, source) {
  const byKey = new Map();
  const versions = new Map();
  for (const entry of entries) {
    if (!entry.body || !entry.key.endsWith('.html')) continue;
    const rel = entry.key.slice(source.length);
    const match = rel.match(/^\/\.da-versions\/[^/]+\/([^/]+)\.html$/);
    if (match) versions.set(match[1], entry);
    else byKey.set(rel, entry);
  }
  return { byKey, versions };
}

/**
 * Dry run: reads every candidate object and plans its restore without writing.
 */
async function planAll({
  values, target, source, prefixes, kinds, paths, client, log, fetchImpl,
}) {
  const report = JSON.parse(await fs.readFile(values['migration-report'], 'utf8'));
  if (report.dryRun !== false || report.target !== target) {
    throw new Error('--migration-report must be the executed migration into this target');
  }
  const migrationEnd = Date.parse(report.finishedAt);
  const snapshot = await readDump(values['source-dump'], { requireComplete: true });
  const index = sourceIndex(snapshot, source);
  const [org, site] = target.split('/');
  const listed = await listSharded(client, SOURCE_BUS, `${target}/`, { concurrency: 8 });
  const candidates = listed.map(({ key, lastModified }) => {
    const rel = key.slice(target.length);
    const { kind } = classifyHlx6(rel);
    return { key, rel, kind, listedLastModified: lastModified };
  }).filter(({ rel, kind }) => kinds.includes(kind) && (kind === 'version' || rel.endsWith('.html')));
  log({ type: 'plan', status: 'listed', objects: listed.length, candidates: candidates.length });

  const objects = [];
  await processQueue([...candidates], async (candidate) => {
    const stored = await readStored(client, candidate.key);
    if (candidate.kind === 'version' && !stored.headers.ContentType?.startsWith('text/html')) return;
    const docPath = candidate.kind === 'version' ? stored.metadata['doc-path-hint'] : candidate.rel;
    if (!matchesPath({ rel: candidate.rel, docPath }, paths)) return;
    const { entry: sourceEntry, native } = findSource(index, { ...candidate, metadata: stored.metadata });
    let state = 'no-source';
    if (sourceEntry && native) {
      state = 'native-version';
    } else if (sourceEntry) {
      const provenance = stored.metadata['da-source-sha256'] === sha256(sourceEntry.body);
      state = provenance && Date.parse(stored.lastModified) <= migrationEnd + 60_000 ? 'untouched' : 'edited';
    }
    objects.push({ ...candidate, docPath, stored, sourceEntry, state });
  }, Number(values.concurrency || 16));
  objects.sort((a, b) => a.key.localeCompare(b.key));

  // Original URL -> media file, from objects whose positions still match the migration output.
  const damToMedia = new Map();
  const conflicts = new Set();
  for (const object of objects.filter(({ state }) => state === 'untouched')) {
    const sourceTokens = imageTokens(object.sourceEntry.body.toString('utf8'));
    const targetTokens = imageTokens(object.stored.html);
    if (sourceTokens.length !== targetTokens.length) continue;
    sourceTokens.forEach(({ url }, position) => {
      const media = prefixes.some((prefix) => url.startsWith(prefix))
        && mediaName(targetTokens[position].url, { org, site });
      if (!media) return;
      if (damToMedia.has(url) && damToMedia.get(url) !== media) conflicts.add(url);
      else damToMedia.set(url, media);
    });
  }
  conflicts.forEach((url) => damToMedia.delete(url));

  // Optionally map URLs only used on edited objects by hashing the original image as the migration did.
  const fetched = {};
  if (values['fetch-missing']) {
    const missing = new Map();
    for (const object of objects.filter(({ state }) => ['edited', 'native-version'].includes(state))) {
      const onPage = new Map(imageTokens(object.stored.html)
        .map(({ url }) => mediaName(url, { org, site })).filter(Boolean)
        .map((name) => [name.replace(/\.[^.]+$/, ''), name]));
      imageTokens(object.sourceEntry.body.toString('utf8')).forEach(({ url }) => {
        if (!prefixes.some((prefix) => url.startsWith(prefix)) || damToMedia.has(url) || conflicts.has(url)) return;
        if (!missing.has(url)) missing.set(url, new Map());
        onPage.forEach((name, base) => missing.get(url).set(base, name));
      });
    }
    await processQueue([...missing.keys()], async (url) => {
      try {
        const response = await fetchImpl(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const base = `media_${mediaHash(Buffer.from(await response.arrayBuffer()))}`;
        const name = missing.get(url).get(base);
        fetched[url] = name ? { media: name } : { media: null, reason: `${base} is not on any edited object using it` };
        if (name) damToMedia.set(url, name);
      } catch (error) {
        fetched[url] = { media: null, reason: error.message };
      }
      log({ type: 'fetch-missing', url, ...fetched[url] });
    }, 8);
  }

  // Second pass: media base name -> original URL from independent evidence. Media that the DA
  // source itself referenced as media were placed by authors and are never converted.
  let mediaToUrl;
  // Per-object evidence (e.g. from API logs of each page's saves): {objectKey: {mediaBase: url}}.
  const objectEvidence = values['resolved-objects']
    && JSON.parse(await fs.readFile(values['resolved-objects'], 'utf8'));
  if (objectEvidence) mediaToUrl = {};
  if (values.resolved) {
    const authored = new Set();
    snapshot.filter(({ key, body }) => body && key.endsWith('.html')).forEach(({ body }) => {
      imageTokens(body.toString('utf8')).forEach(({ url }) => {
        const media = mediaName(url, { org, site });
        if (media) authored.add(media.replace(/\.[^.]+$/, ''));
      });
    });
    // Values: `{ url, evidence: 'src'|'hash' }`; a plain URL string counts as `src`.
    mediaToUrl = Object.fromEntries(Object.entries(JSON.parse(await fs.readFile(values.resolved, 'utf8')))
      .map(([media, value]) => [media, typeof value === 'string' ? { url: value, evidence: 'src' } : value])
      .filter(([media, { url, evidence }]) => /^media_[0-9a-f]+$/.test(media) && !authored.has(media)
        && ['src', 'hash'].includes(evidence) && prefixes.some((prefix) => url.startsWith(prefix))));
    log({ type: 'plan', status: 'resolved-map', entries: Object.keys(mediaToUrl).length, authoredExcluded: authored.size });
  }

  const failed = new Set((report.imageErrors || []).map(({ url }) => url));
  const entries = [];
  const snapshotByKey = mediaToUrl && new Map(snapshot.map((entry) => [entry.key, entry]));
  for (const object of objects) {
    let objectMap;
    let protection;
    if (mediaToUrl) {
      if (object.sourceEntry) {
        protection = sourceProtection(object.sourceEntry.body.toString('utf8'), { prefixes, source, byKey: snapshotByKey });
      }
      object.resolvedMedia = objectEvidence && Object.fromEntries(Object.entries(objectEvidence[object.key] || {})
        .filter(([media, url]) => /^media_[0-9a-f]+$/.test(media) && prefixes.some((prefix) => url.startsWith(prefix))));
      objectMap = objectEvidence
        ? objectMediaMap(Object.fromEntries(Object.entries(object.resolvedMedia).map(([media, url]) => [media, { url, evidence: 'src' }])), {
          hasSource: true, protectedMedia: [...(protection?.protectedMedia || [])],
        })
        : objectMediaMap(mediaToUrl, {
          hasSource: Boolean(object.sourceEntry), protectedMedia: [...(protection?.protectedMedia || [])],
        });
      object.state = 'mapped';
      object.mappedSourceKey = object.sourceEntry?.key;
      object.sourceEntry = undefined;
    }
    const base = {
      key: object.key, rel: object.rel, kind: object.kind, docPath: object.docPath, state: object.state,
      etag: object.stored.etag, versionId: object.stored.versionId, lastModified: object.stored.lastModified,
      beforeSha: object.stored.sha, sourceKey: object.sourceEntry?.key ?? object.mappedSourceKey,
      ...(protection?.protectedMedia.size && { protectedMedia: [...protection.protectedMedia] }),
      ...(object.resolvedMedia && Object.keys(object.resolvedMedia).length && { resolvedMedia: object.resolvedMedia }),
    };
    if ((!object.sourceEntry && !mediaToUrl) || !object.stored.utf8Safe) {
      const media = imageTokens(object.stored.html).filter(({ url }) => mediaName(url, { org, site })).length;
      entries.push({ ...base, status: object.stored.utf8Safe ? 'skipped' : 'review', mediaReferences: media,
        ...(!object.stored.utf8Safe && { issues: [{ reason: 'body is not valid UTF-8' }] }) });
      continue;
    }
    const plans = prefixes.map((prefix) => planRestore({
      sourceHtml: object.sourceEntry?.body.toString('utf8'), targetHtml: object.stored.html,
      mode: restoreMode(object.state), prefix, damToMedia, mediaToUrl: objectMap, org, site,
    }));
    const replacements = plans.flatMap((plan) => plan.replacements);
    const issues = plans.flatMap((plan) => plan.issues);
    if (replacements.length && protection?.unverifiable.length) {
      issues.push({ reason: 'source has non-original images of unknown bytes', urls: protection.unverifiable });
    }
    const skipped = plans.flatMap((plan) => plan.skipped);
    if (replacements.some(({ to }) => conflicts.has(to))) {
      issues.push({ reason: 'URL maps to several media files across the site' });
    }
    let status = issues.length ? 'review' : (replacements.length ? 'restore' : 'no-change');
    let afterSha;
    if (status === 'restore') {
      const after = applyRestore(object.stored.html, replacements);
      const problems = verifyRestore(object.stored.html, after, replacements);
      if (problems.length) {
        status = 'review';
        issues.push(...problems.map((reason) => ({ reason })));
      } else {
        afterSha = sha256(Buffer.from(after, 'utf8'));
      }
    }
    entries.push({
      ...base, status, afterSha,
      replacements: replacements.map(({ index: position, attr, from, to }) => ({
        index: position, attr, from, to, ...(failed.has(to) && { previouslyFailed: true }),
      })),
      ...(issues.length && { issues }), ...(skipped.length && { skipped }),
    });
    log({ type: 'object', key: object.key, kind: object.kind, state: object.state, status, replacements: replacements.length, issues: issues.length });
  }
  const selected = entries;
  return {
    damToMedia: Object.fromEntries(damToMedia), conflicts: [...conflicts], fetched,
    ...(mediaToUrl && { mediaToUrl }), entries: selected,
    migration: { startedAt: report.startedAt, finishedAt: report.finishedAt },
  };
}

function summarize(entries) {
  const summary = {};
  for (const { kind, state, status, replacements = [] } of entries) {
    const row = (summary[`${kind}/${state}`] ||= {
      objects: 0, restore: 0, review: 0, 'no-change': 0, skipped: 0, urls: 0,
    });
    row.objects += 1;
    row[status] += 1;
    if (status === 'restore') row.urls += replacements.length;
  }
  return summary;
}

async function resolveScope(target, source, client, values) {
  const busId = async (orgSite) => {
    const [org, site] = orgSite.split('/');
    const { body } = await getObject(client, 'helix-config-bus', `orgs/${org}/sites/${site}.json`);
    const config = JSON.parse(body.toString('utf8'));
    const { content } = config;
    return typeof content?.fixedContentBusId === 'string' && content.fixedContentBusId
      ? content.fixedContentBusId : content?.contentBusId;
  };
  const [org, hlx6Site] = target.split('/');
  const [daOrg, daSite] = source.split('/');
  const hlx6ContentBusId = await busId(target);
  const daContentBusId = source === target ? hlx6ContentBusId : await busId(source);
  const scope = createScope({
    org, daOrg, daSite, hlx6Site, daContentBusId, hlx6ContentBusId,
  });
  return { scope, roleArn: values['role-arn'] || process.env.MIGRATION_ROLE_ARN || ROLE_ARN };
}

function putParams(key, html, stored, metadata, ifMatch) {
  const body = Buffer.from(html, 'utf8');
  return {
    Bucket: SOURCE_BUS,
    Key: key,
    Body: stored.headers.ContentEncoding === 'gzip' ? gzipSync(body) : body,
    ...stored.headers,
    Metadata: metadata,
    IfMatch: ifMatch,
  };
}

/**
 * Byte-exact backups of objects before they are overwritten, plus the ETag each write produced.
 * `manifest.jsonl` and `written.jsonl` are append-only and fsynced per object, so a backup
 * directory always allows `--rollback`, also after an interrupted run.
 */
async function openBackupStore(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const manifest = await fs.open(path.join(directory, 'manifest.jsonl'), 'a', 0o600);
  const written = await fs.open(path.join(directory, 'written.jsonl'), 'a', 0o600);
  return {
    directory,
    async save(key, stored) {
      const file = `${sha256(`${key}|${stored.etag}`)}.raw`;
      await fs.writeFile(path.join(directory, file), stored.raw, { mode: 0o600, flag: 'wx' });
      await manifest.appendFile(`${JSON.stringify({
        key, etag: stored.etag, versionId: stored.versionId, lastModified: stored.lastModified,
        headers: stored.headers, metadata: stored.metadata, sha: stored.sha, file, savedAt: new Date().toISOString(),
      })}\n`);
      await manifest.sync();
    },
    async written(key, stored) {
      await written.appendFile(`${JSON.stringify({ key, etag: stored.etag, sha: stored.sha })}\n`);
      await written.sync();
    },
    async close() {
      await manifest.close();
      await written.close();
    },
  };
}

function sameHeaders(actual, expected) {
  return JSON.stringify(Object.entries(actual.headers).sort()) === JSON.stringify(Object.entries(expected.headers).sort())
    && JSON.stringify(Object.entries(actual.metadata).sort()) === JSON.stringify(Object.entries(expected.metadata).sort());
}

/**
 * Executes selected `restore` entries of a dry-run plan. Each write is conditional on the ETag
 * read during the plan, preceded by a byte-exact local backup and followed by verification.
 */
async function executePlan({
  plan, values, target, scope, prefixes, paths, limit, writeClient, log, backupDir,
}) {
  const [org, site] = target.split('/');
  const damToMedia = new Map(Object.entries(plan.damToMedia));
  const mediaToUrl = plan.mediaToUrl || {};
  const snapshot = await readDump(values['source-dump'] || plan.sourceDump, { requireComplete: true });
  const index = sourceIndex(snapshot, plan.source);
  let selected = plan.entries.filter((entry) => entry.status === 'restore' && matchesPath(entry, paths));
  if (limit) selected = selected.slice(0, limit);
  const backups = await openBackupStore(backupDir);
  const results = [];
  let stop;
  try {
    await processQueue([...selected], async (entry) => {
      if (stop) return;
      const result = { key: entry.key, kind: entry.kind };
      try {
        const stored = await readStored(writeClient, entry.key);
        if (stored.etag !== entry.etag || stored.sha !== entry.beforeSha) {
          results.push({ ...result, status: 'changed-since-plan' });
          log({ type: 'restore', key: entry.key, status: 'changed-since-plan' });
          return;
        }
        let sourceEntry;
        if (entry.state !== 'mapped') {
          ({ entry: sourceEntry } = findSource(index, { ...entry, metadata: stored.metadata }));
          if (!sourceEntry || sourceEntry.key !== entry.sourceKey) throw new Error('Source object differs from the dry run');
        }
        const replacements = prefixes.flatMap((prefix) => planRestore({
          sourceHtml: sourceEntry?.body.toString('utf8'), targetHtml: stored.html,
          mode: restoreMode(entry.state), prefix, damToMedia, org, site,
          mediaToUrl: entry.resolvedMedia
            ? objectMediaMap(Object.fromEntries(Object.entries(entry.resolvedMedia).map(([media, url]) => [media, { url, evidence: 'src' }])), {
              hasSource: true, protectedMedia: entry.protectedMedia,
            })
            : objectMediaMap(mediaToUrl, { hasSource: Boolean(entry.sourceKey), protectedMedia: entry.protectedMedia }),
        }).replacements);
        const after = applyRestore(stored.html, replacements);
        const planned = entry.replacements.map(({ index: position, from, to }) => `${position}:${from}>${to}`).join('|');
        const replanned = replacements.map(({ index: position, from, to }) => `${position}:${from}>${to}`).join('|');
        if (planned !== replanned || sha256(Buffer.from(after, 'utf8')) !== entry.afterSha
          || verifyRestore(stored.html, after, replacements).length) {
          throw new Error('Re-planned restore differs from the dry run');
        }
        await backups.save(entry.key, stored);
        const metadata = { ...stored.metadata };
        if ('uncompressed-length' in metadata) metadata['uncompressed-length'] = String(Buffer.byteLength(after));
        const response = await putObject(writeClient, scope,
          putParams(entry.key, after, stored, metadata, stored.etag));
        const written = await readStored(writeClient, entry.key);
        const expected = { headers: stored.headers, metadata };
        if (written.sha !== entry.afterSha || !sameHeaders(written, expected)) {
          stop = `Verification failed after writing ${entry.key}`;
          results.push({ ...result, status: 'verify-failed', etag: written.etag });
          log({ type: 'restore', key: entry.key, status: 'verify-failed' });
          return;
        }
        results.push({
          ...result, status: 'restored', replacements: replacements.length,
          previousEtag: stored.etag, previousVersionId: stored.versionId, etag: written.etag, versionId: response.VersionId,
        });
        await backups.written(entry.key, written);
        log({ type: 'restore', key: entry.key, status: 'restored', replacements: replacements.length, versionId: response.VersionId });
      } catch (error) {
        const status = error.$metadata?.httpStatusCode === 412 || error.storageError?.httpStatusCode === 412
          ? 'changed-concurrently' : 'failed';
        results.push({ ...result, status, error: error.message });
        log({ type: 'restore', key: entry.key, status, error: error.message });
        if (status === 'failed') stop = `${entry.key}: ${error.message}`;
      }
    }, Number(values.concurrency || 4));
  } finally {
    await backups.close();
  }
  return { results, stop };
}

async function rollback({
  backupDir, target, scope, writeClient, log, paths, newBackupDir,
}) {
  const read = async (name) => (await fs.readFile(path.join(backupDir, name), 'utf8'))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const writtenByKey = new Map((await read('written.jsonl')).map((item) => [item.key, item]));
  const results = [];
  const backups = await openBackupStore(newBackupDir);
  try {
  for (const backup of await read('manifest.jsonl')) {
    if (!backup.key.startsWith(`${target}/`)) throw new Error(`Backup outside target: ${backup.key}`);
    if (!matchesPath({ rel: backup.key.slice(target.length), docPath: backup.metadata['doc-path-hint'] }, paths)) continue;
    const ours = writtenByKey.get(backup.key);
    const current = await readStored(writeClient, backup.key);
    if (!ours || current.etag !== ours.etag) {
      // Never overwrite a newer author edit, or an object the restore did not change.
      results.push({ key: backup.key, status: ours ? 'changed-since-restore' : 'not-restored' });
      log({ type: 'rollback', key: backup.key, status: results.at(-1).status });
      continue;
    }
    const raw = await fs.readFile(path.join(backupDir, backup.file));
    if (sha256(backup.headers.ContentEncoding === 'gzip' ? gunzipSync(raw) : raw) !== backup.sha) {
      throw new Error(`Backup file is corrupt: ${backup.file}`);
    }
    // The restored content is backed up too, so a rollback can itself be rolled back.
    await backups.save(backup.key, current);
    const response = await putObject(writeClient, scope, {
      Bucket: SOURCE_BUS, Key: backup.key, Body: raw, ...backup.headers, Metadata: backup.metadata, IfMatch: current.etag,
    });
    const restored = await readStored(writeClient, backup.key);
    const status = restored.sha === backup.sha && sameHeaders(restored, backup) ? 'rolled-back' : 'verify-failed';
    if (status === 'rolled-back') await backups.written(backup.key, restored);
    results.push({
      key: backup.key, status, previousEtag: current.etag, previousVersionId: current.versionId, versionId: response.VersionId,
    });
    log({ type: 'rollback', key: backup.key, status, versionId: response.VersionId });
    if (status !== 'rolled-back') break;
  }
  } finally {
    await backups.close();
  }
  return results;
}

export async function restoreCli(args, {
  awsAuth = createAwsAuth(),
  createReadClient = (credentials) => readOnlyClient(createClient('hlx6', { credentials, retryMode: 'adaptive' })),
  createWriteClient = (scope, roleArn, credentials) => createMigrationClient(scope, roleArn, undefined, { credentials }),
  fetchImpl = fetch,
} = {}) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      'source-dump': { type: 'string' },
      'migration-report': { type: 'string' },
      prefix: { type: 'string', multiple: true },
      'fetch-missing': { type: 'boolean' },
      resolved: { type: 'string' },
      'resolved-objects': { type: 'string' },
      kinds: { type: 'string', default: KINDS.join(',') },
      path: { type: 'string', multiple: true },
      limit: { type: 'string' },
      plan: { type: 'string' },
      execute: { type: 'boolean', short: 'x' },
      rollback: { type: 'string' },
      concurrency: { type: 'string' },
      'role-arn': { type: 'string' },
      'env-file': { type: 'string', short: 'e', default: '.dev.vars' },
      out: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return undefined;
  }
  const [target] = positionals;
  if (positionals.length !== 1 || !SITE.test(target)) throw new Error('Expected one target org/site');
  const kinds = values.kinds.split(',');
  if (kinds.some((kind) => !KINDS.includes(kind))) throw new Error(`--kinds must be among ${KINDS.join(',')}`);
  const paths = values.path || [];
  const limit = values.limit === undefined ? 0 : Number(values.limit);
  if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit must be a positive integer');
  if (values.execute && !values.plan && !values.rollback) throw new Error('-x requires --plan or --rollback');
  if (values.rollback && !values.execute) throw new Error('--rollback requires -x');

  const mode = values.rollback ? 'rollback' : (values.execute ? 'execute' : 'plan');
  const startedAt = new Date().toISOString();
  const [org, site] = target.split('/');
  const out = values.out || path.join('analysis', org, site,
    `restore-image-urls-${mode}-${startedAt.replaceAll(':', '-')}.json`);
  await fs.mkdir(path.dirname(out), { recursive: true });
  const reportFile = await fs.open(out, 'wx', 0o600);
  const activityLog = createMigrationLog(out);
  const log = (event) => activityLog.write(event);
  console.log(`Activity logs: ${activityLog.directory}`);
  const result = { mode, target, startedAt, activityLog: activityLog.directory, blockers: [] };
  try {
    applyDevVars(await fs.readFile(values['env-file'], 'utf8'));
    const readClient = createReadClient(awsAuth.credentials);
    if (mode === 'plan') {
      const prefixes = values.prefix || [];
      if (!prefixes.length || prefixes.some((prefix) => !/^https:\/\/[^/]+\/./.test(prefix))) {
        throw new Error('--prefix must be an absolute https URL with a path');
      }
      if (!values['source-dump'] || !values['migration-report']) throw new Error('Planning requires --source-dump and --migration-report');
      if (values.resolved && values['resolved-objects']) throw new Error('--resolved and --resolved-objects cannot be combined');
      const source = values.source || target;
      if (!SITE.test(source)) throw new Error('Invalid --source');
      Object.assign(result, {
        source, prefixes, kinds, paths, sourceDump: path.resolve(values['source-dump']),
        ...await planAll({ values, target, source, prefixes, kinds, paths, client: readClient, log, fetchImpl: readOnlyFetch(fetchImpl) }),
      });
      result.summary = summarize(result.entries);
      console.log(`Dry run, no writes. Plan: ${out}`);
      console.table(result.summary);
    } else {
      const plan = values.plan ? JSON.parse(await fs.readFile(values.plan, 'utf8')) : undefined;
      if (plan && (plan.mode !== 'plan' || plan.target !== target)) throw new Error('--plan must be a dry-run plan for this target');
      const { scope, roleArn } = await resolveScope(target, plan?.source || values.source || target, readClient, values);
      const writeClient = createWriteClient(scope, roleArn, awsAuth.credentials);
      result.roleArn = roleArn;
      if (mode === 'rollback') {
        result.rollbackOf = path.resolve(values.rollback);
        result.backupDir = path.resolve(`${out}.backup`);
        console.log(`Backups: ${result.backupDir}`);
        result.results = await rollback({
          backupDir: values.rollback, target, scope, writeClient, log, paths, newBackupDir: result.backupDir,
        });
      } else {
        result.plan = path.resolve(values.plan);
        result.backupDir = path.resolve(`${out}.backup`);
        console.log(`Backups: ${result.backupDir}`);
        const { results, stop } = await executePlan({
          plan, values, target, scope, prefixes: plan.prefixes, paths, limit, writeClient, log, backupDir: result.backupDir,
        });
        result.results = results;
        if (stop) result.blockers.push(stop);
      }
      const counts = {};
      result.results.forEach(({ status }) => { counts[status] = (counts[status] || 0) + 1; });
      result.counts = counts;
      console.log(JSON.stringify(counts));
    }
  } catch (error) {
    result.blockers.push(error.message);
    log({ type: 'run', status: 'blocked', error: error.message });
  } finally {
    result.finishedAt = new Date().toISOString();
    // One append-only ledger per site records every run, its outputs and how to revert it.
    const ledger = path.join(path.dirname(out), 'restore-ledger.jsonl');
    await fs.mkdir(path.dirname(ledger), { recursive: true });
    await fs.appendFile(ledger, `${JSON.stringify({
      startedAt, finishedAt: result.finishedAt, user: os.userInfo().username, mode, target,
      report: path.resolve(out), activityLog: activityLog.directory, plan: result.plan,
      backupDir: result.backupDir, rollbackOf: result.rollbackOf, paths, limit: limit || undefined,
      counts: result.counts, summary: result.summary, blockers: result.blockers,
      ...(result.backupDir && { revert: `node bin/restore-image-urls.js ${target} --rollback ${result.backupDir} -x` }),
    })}\n`, { mode: 0o600 });
    await reportFile.writeFile(JSON.stringify(result, null, 2));
    await reportFile.close();
    log({ type: 'run', status: result.blockers.length ? 'blocked' : 'completed', report: path.resolve(out) });
    activityLog.close();
    console.log(`Report: ${out}`);
    if (result.blockers.length) console.error(`Blocked: ${result.blockers.join('; ')}`);
  }
  return result;
}
