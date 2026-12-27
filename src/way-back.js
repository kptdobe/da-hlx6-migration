import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { readDump } from './dump.js';
import { fromStorage } from './way-back-storage.js';
import { assertDocument, assertSite, convertSource, daPath, encodePath } from './way-back-content.js';

const ID = /^[a-z0-9_-]+$/i;
const HASH = /^[0-9a-f]{64}$/;
const TYPE = /^[\w.+-]+\/[\w.+-]+(?:;\s?charset=[\w-]+)?$/i;
const ETAG = /^"[\x21\x23-\x7e]*"$/;
const MANIFEST = 'manifest.json';
const JOURNAL = 'restore.jsonl';
const digest = (body) => createHash('sha256').update(body).digest('hex');

function cutoff(since) {
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(since) || !Number.isFinite(Date.parse(since))) {
    throw new Error('The switch time (--since) must be an ISO timestamp with a timezone');
  }
  return Date.parse(since);
}

function client({ token, fetchImpl = fetch, intervalMs = 500 }) {
  return async (url, { method = 'GET', ...options } = {}) => {
    if (intervalMs) await delay(intervalMs);
    const response = await fetchImpl(url, {
      ...options, method, redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'da-hlx6-migration-way-back', ...options.headers },
    });
    if (response.status === 429) {
      await response.body?.cancel();
      throw Object.assign(new Error(`HTTP 429 for ${method} ${url}; stop and wait (Retry-After: ${response.headers.get('retry-after') || 'not supplied'})`), { status: 429, method });
    }
    return response;
  };
}

async function expectStatus(response, accepted, operation) {
  if (!accepted.includes(response.status)) {
    await response.body?.cancel();
    throw new Error(`${operation}: HTTP ${response.status}`);
  }
  return response;
}

function assertLegacy(response) {
  if (!response.headers.has('x-da-actions')) {
    throw new Error('Could not verify legacy DA routing (missing x-da-actions); no further writes');
  }
}

function sourceClient(get, source) {
  const [org, site] = source.split('/');
  const base = `https://api.aem.live/${org}/sites/${site}/source`;
  return (file, options) => get(`${base}${encodePath(file)}`, options);
}

async function listFolder(get, dir, uncheckedFolders) {
  const response = await get(dir);
  const reason = response.headers.get('x-error');
  if (response.status === 400 && reason === '[admin] Invalid folder path') {
    await response.body?.cancel();
    uncheckedFolders.push({ path: dir, status: response.status, reason });
    return null;
  }
  await expectStatus(response, dir === '/' ? [200] : [200, 404], `List ${dir}`);
  if (response.status === 404) {
    await response.body?.cancel();
    return [];
  }
  return (await response.json()).flatMap((item) => {
    const name = item.name.replace(/\/$/, '');
    if (!name || name.includes('/') || ['.', '..', '.props', '.versions', '.history', '.da-versions', '.trash'].includes(name)) return [];
    const folder = item['content-type'] === 'application/folder';
    return [{ file: `${dir}${name}`, folder, modified: Date.parse(item['last-modified']), id: item['doc-id'] }];
  });
}

async function listHlx6(get, uncheckedFolders, root = '/') {
  const documents = [];
  const dirs = [root];
  for (const dir of dirs) {
    for (const row of (await listFolder(get, dir, uncheckedFolders)) ?? []) {
      if (row.folder) dirs.push(`${row.file}/`);
      else documents.push(row);
    }
  }
  return documents;
}

const versionable = (file) => /\.(html|json)$/i.test(file);

async function changedSince(get, { file, modified }, since, operations) {
  if (modified >= since) return true;
  if (!versionable(file)) return false;
  // A copy or a move to trash can carry the original object's modification metadata.
  const response = await expectStatus(await get(`${file}/.history`), [200], `Read history ${file}`);
  const { entries, truncated } = await response.json();
  if (entries.some(({ operation, timestamp }) => timestamp >= since && operations.includes(operation))) return true;
  if (truncated && entries.at(-1)?.timestamp >= since) throw new Error(`History does not reach the switch time: ${file}`);
  return false;
}

async function readHlx6(get, { file, id }) {
  const response = await expectStatus(await get(file), [200], `Read ${file}`);
  if (!id || response.headers.get('x-doc-id') !== id) {
    await response.body?.cancel();
    throw new Error(`Source document ID did not match the listing for ${file}; use an exact-key Helix 6 snapshot`);
  }
  return response;
}

async function requestedFiles(get, files, uncheckedFolders) {
  const folders = new Map();
  const result = [];
  for (const file of files) {
    assertDocument(file);
    const folder = file.slice(0, file.lastIndexOf('/') + 1);
    if (!folders.has(folder)) folders.set(folder, await listFolder(get, folder, uncheckedFolders));
    const listing = folders.get(folder);
    if (listing === null) continue;
    const row = listing.find((entry) => !entry.folder && entry.file === file);
    if (!row) throw new Error(`Source did not list the exact path ${file}; use an exact-key Helix 6 snapshot`);
    result.push(row);
  }
  return result;
}

async function fromSourceBus(get, since, files, uncheckedFolders) {
  const entries = [];
  const documents = files.length ? await requestedFiles(get, files, uncheckedFolders)
    : await listHlx6(get, uncheckedFolders);
  for (const row of documents) {
    if (!files.length && !await changedSince(get, row, since, ['copy', 'create', 'edit'])) continue;
    assertDocument(row.file);
    const response = await readHlx6(get, row);
    entries.push({ file: row.file, contentType: response.headers.get('content-type'), body: Buffer.from(await response.arrayBuffer()) });
  }
  if (files.length) return entries;

  const present = new Set(documents.map(({ file }) => file));
  for (const row of await listHlx6(get, uncheckedFolders, '/.trash/')) {
    if (!await changedSince(get, row, since, ['trash'])) continue;
    const tombstone = await readHlx6(get, row);
    const original = tombstone.headers.get('x-doc-path');
    if (!original || present.has(original)) {
      await tombstone.body?.cancel();
      continue;
    }
    assertDocument(original);
    const contentType = tombstone.headers.get('content-type');
    const body = Buffer.from(await tombstone.arrayBuffer());
    const current = await expectStatus(await get(original), [200, 404], `Check deleted path ${original}`);
    await current.body?.cancel();
    if (current.status === 404) {
      entries.push({ file: original, contentType, body, deleted: true });
      present.add(original);
    }
  }
  return entries;
}

async function fromDump(snapshot, source, since, files) {
  const entries = await readDump(snapshot, {
    requireComplete: true,
    validateSnapshot(metadata) {
      if (metadata.backend !== 'hlx6' || `${metadata.org}/${metadata.site}` !== source) {
        throw new Error(`Snapshot is not a Helix 6 dump of ${source}`);
      }
    },
    selectEntries: (rows) => rows.filter(({ key, rel, lastModified, kind }) => key === `${source}${rel}`
      && ['doc', 'sheet', 'media'].includes(kind)
      && (files.length ? files.includes(rel) : Date.parse(lastModified) >= since)),
  });
  if (files.some((file) => !entries.some(({ rel }) => rel === file))) {
    throw new Error('At least one requested source file was not in the snapshot');
  }
  return entries.map(({ rel: file, contentType, contentEncoding, body }) => ({
    file, contentType, body: contentEncoding === 'gzip' ? gunzipSync(body) : body,
  }));
}

function checkPaths(documents, prefix = '') {
  const targets = new Set();
  const sources = new Set();
  for (const { path: file, targetPath } of documents) {
    assertDocument(file);
    if (sources.has(file)) throw new Error(`Duplicate Helix 6 path: ${file}`);
    sources.add(file);
    const destination = daPath(assertDocument(targetPath));
    if (prefix && !destination.startsWith(`${prefix}/`)) throw new Error(`Path outside the export prefix: ${targetPath}`);
    if (targets.has(destination)) throw new Error(`Duplicate DA path: ${targetPath}`);
    targets.add(destination);
  }
}

/** Export source bytes and an explicit restore manifest. This function never sends mutations. */
export async function exportWayBack({
  dir, source, target, since, files = [], pathMap = {}, imageMappings = [], snapshot,
  storage, onStorageProgress, prefix = '', mediaBase, log = () => {}, ...http
}) {
  assertSite(source);
  assertSite(target);
  const date = cutoff(since);
  const targetPrefix = prefix ? daPath(assertDocument(`${prefix}/check.html`)).slice(0, -'/check.html'.length) : '';
  if (mediaBase && new URL(mediaBase).origin !== mediaBase) throw new Error('Media base must be an HTTPS origin');
  if (mediaBase && !mediaBase.startsWith('https://')) throw new Error('Media base must be an HTTPS origin');
  await fs.mkdir(dir, { mode: 0o700 });
  const manifest = { version: 1, source, target, since, prefix: targetPrefix, documents: [], uncheckedFolders: [] };
  async function makeRow({ file, contentType, body, deleted, lastModified, trashPath, refusal }) {
    const mapped = Object.hasOwn(pathMap, file) ? pathMap[file] : file;
    const row = {
      path: file, targetPath: `${prefix}${mapped}`, change: deleted ? 'deleted' : 'upsert',
      ...(lastModified && { lastModified }), ...(trashPath && { trashPath }),
    };
    if (refusal || isStructuredContent(file, contentType, body)
      || ((versionable(file) || versionable(mapped)) && path.extname(file).toLowerCase() !== path.extname(mapped).toLowerCase())) {
      row.change = 'refused';
      row.reason = refusal || 'Structured content and path maps that change document format need manual conversion';
    } else if (!deleted) {
      if (!contentType || !TYPE.test(contentType)) throw new Error(`Missing or invalid content type for ${file}`);
      const converted = convertSource(body, contentType, {
        source, target, mediaBase, pathMap, imageMappings, prefix: targetPrefix,
      });
      row.contentType = contentType;
      row.sha256 = digest(converted);
      if (contentType.startsWith('text/html') && /about:error/.test(converted.toString('utf8'))) row.warning = 'Source already contains about:error';
      await fs.writeFile(path.join(dir, row.sha256), converted, { mode: 0o600 });
    }
    return row;
  }
  if (snapshot && storage) throw new Error('Choose either a local snapshot or live source storage');
  if (storage) {
    manifest.documents = await fromStorage({
      client: storage, source, since: date, files, pathMap, onEntry: makeRow,
      intervalMs: http.intervalMs, onProgress: onStorageProgress,
    });
  } else {
    const entries = snapshot ? await fromDump(snapshot, source, date, files)
      : await fromSourceBus(sourceClient(client(http), source), date, files, manifest.uncheckedFolders);
    for (const entry of entries) manifest.documents.push(await makeRow(entry));
  }
  manifest.documents.sort((a, b) => a.path.localeCompare(b.path));
  checkPaths(manifest.documents, targetPrefix);
  manifest.documents.forEach(log);
  await fs.writeFile(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return manifest;
}

function isStructuredContent(file, contentType, body) {
  if (/^\/\.da\/forms\/schemas\/[^/]+\.json$/i.test(file)) return true;
  if (contentType?.split(';')[0] !== 'application/json') return false;
  const { metadata } = JSON.parse(body.toString('utf8').replace(/^\uFEFF/, '')) ?? {};
  return typeof metadata?.schemaName === 'string' && !!metadata.schemaName.trim();
}

async function readBundle(dir, target) {
  const raw = await fs.readFile(path.join(dir, MANIFEST));
  const manifest = JSON.parse(raw);
  if (manifest.version !== 1 || manifest.target !== assertSite(target) || !Array.isArray(manifest.documents)) {
    throw new Error('Expected a version 1 export for this exact DA target');
  }
  assertSite(manifest.source);
  const since = cutoff(manifest.since);
  const { documents } = manifest;
  checkPaths(documents, manifest.prefix);
  for (const row of documents) {
    if (row.change === 'deleted' || row.change === 'refused') continue;
    if (row.change !== 'upsert' || !HASH.test(row.sha256) || !TYPE.test(row.contentType)) {
      throw new Error(`Invalid manifest record: ${row.path}`);
    }
    await readBody(dir, row);
  }
  return { since, documents, manifestHash: digest(raw) };
}

async function readBody(dir, { path: file, sha256 }) {
  const local = path.join(dir, sha256);
  if (!(await fs.lstat(local)).isFile()) throw new Error(`Not a regular export file: ${file}`);
  const body = await fs.readFile(local);
  if (digest(body) !== sha256) throw new Error(`Export checksum differs for ${file}`);
  return body;
}

function legacyClient(request, target) {
  const base = 'https://admin.da.live';
  const req = (route, file, options) => request(`${base}/${route}/${target}${file}`, options);
  return {
    async check() {
      const response = await expectStatus(await req('list', '/'), [200], 'Check DA routing');
      await response.body?.cancel();
      assertLegacy(response);
    },
    async read(file) {
      const response = await expectStatus(await req('source', file), [200, 404], `Read DA ${file}`);
      assertLegacy(response);
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      return {
        id: response.headers.get('x-da-id'),
        etag: response.headers.get('etag')?.replace(/^W\//, ''),
        modified: response.headers.get('last-modified'),
        sha256: digest(Buffer.from(await response.arrayBuffer())),
      };
    },
    async version(file, current, label) {
      const response = await expectStatus(await req('versionsource', file, {
        method: 'POST', headers: { 'content-type': 'application/json', 'if-match': current.etag },
        body: JSON.stringify({ label }),
      }), [201], `Create DA version ${file}`);
      await response.body?.cancel();
      const listing = await expectStatus(await req('versionlist', file), [200], `List DA versions ${file}`);
      const { url } = (await listing.json()).find((item) => item.label === label) ?? {};
      const prefix = `/versionsource/${target}/${current.id}/`;
      if (typeof url !== 'string' || !url.startsWith(prefix) || !/^[\w-]+\.[a-z0-9]+$/i.test(url.slice(prefix.length))) {
        throw new Error(`Could not locate labelled DA version of ${file}`);
      }
      const snapshot = await expectStatus(await request(`${base}${url}`), [200], `Read DA version ${file}`);
      if (digest(Buffer.from(await snapshot.arrayBuffer())) !== current.sha256) {
        throw new Error(`DA version differs from the document read before versioning: ${file}`);
      }
      return url;
    },
    async put(file, current, id, body, contentType) {
      const form = new FormData();
      form.set('data', new Blob([body], { type: contentType }), file.split('/').at(-1));
      // Legacy DA accepts this GUID; the H6 bridge rejects the entire request before forwarding.
      form.set('guid', id);
      const response = await expectStatus(await req('source', file, {
        method: 'PUT', headers: current ? { 'if-match': current.etag } : { 'if-none-match': '*' }, body: form,
      }), [200, 201, 409, 412], `Write DA ${file}`);
      await response.body?.cancel();
      if ([409, 412].includes(response.status)) return false;
      if (response.headers.get('x-da-id') !== id) throw new Error(`DA did not return the expected document ID for ${file}`);
      return true;
    },
    async delete(file, current) {
      const response = await expectStatus(await req('source', file, {
        method: 'DELETE', headers: { 'if-match': current.etag },
      }), [204], `Delete DA ${file}`);
      await response.body?.cancel();
    },
  };
}

function sameRead(a, b, ignoreModified = false) {
  return a && b && a.id === b.id && a.etag === b.etag && a.sha256 === b.sha256
    && (ignoreModified || a.modified === b.modified);
}

function previewPath(file) {
  if (file.split('/').some((part) => part.startsWith('.'))) return undefined;
  return file.replace(/\/index\.html$/, '/').replace(/\.html$/, '');
}

async function loadJournal(file, manifestHash) {
  const state = new Map();
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  for (const line of text.split('\n').filter(Boolean)) {
    const { bundle, path: doc, checkpoint, status, retryCreate } = JSON.parse(line);
    if (bundle !== manifestHash) throw new Error('Restore journal belongs to a different export manifest');
    if (checkpoint) state.set(doc, { checkpoint });
    else if (status === 'stopped' && state.has(doc)) state.get(doc).retryCreate = retryCreate === true;
  }
  return state;
}

/** Apply only to legacy storage. The operator must stop all other writers first. */
export async function restoreWayBack({
  dir, target, execute = false, creates = false, deletes = false, legacyReady = false, signal, log = () => {}, ...http
}) {
  if (execute && !legacyReady) throw new Error('Use --legacy-ready only after restoring legacy routing, disabling dual writes and freezing writes');
  const { since, documents, manifestHash } = await readBundle(dir, target);
  const da = legacyClient(client(http), target);
  const journal = path.join(dir, JOURNAL);
  const lockPath = path.join(dir, '.restore.lock');
  const lock = execute && await fs.open(lockPath, 'wx', 0o600);
  try {
    const state = await loadJournal(journal, manifestHash);
    const outcomes = [];
    const preview = { forceUpdate: true, paths: [], deleted: [] };
    if (execute) await fs.rm(path.join(dir, 'force-preview.json'), { force: true });
    await da.check();
    const record = async (row, detail) => {
      if (execute) await fs.appendFile(journal, `${JSON.stringify({ bundle: manifestHash, at: new Date().toISOString(), path: row.path, targetPath: row.targetPath, ...detail })}\n`, { mode: 0o600, flush: true });
    };
    const ordered = [...documents.filter(({ change }) => change !== 'deleted'), ...documents.filter(({ change }) => change === 'deleted')];
    let blockDeletes = false;
    for (const row of ordered) {
      signal?.throwIfAborted();
      const file = daPath(row.targetPath);
      const save = (detail) => record(row, detail);
      let result;
      try {
        result = await restoreDocument({ dir, da, since, file, row, execute, creates, deletes, blockDeletes, previous: state.get(row.path), save });
      } catch (error) {
        await save({ status: 'stopped', reason: error.message, retryCreate: error.status === 429 && error.method === 'PUT' });
        throw error;
      }
      const { status, reason, previewNeeded } = result;
      blockDeletes ||= status === 'conflict' || status === 'refused';
      const outcome = { path: row.path, targetPath: row.targetPath, status, ...(reason && { reason }) };
      await save({ status, ...(reason && { reason }) });
      log(outcome);
      outcomes.push(outcome);
      const web = previewPath(file);
      if (web && previewNeeded) preview[row.change === 'deleted' ? 'deleted' : 'paths'].push(web);
    }
    if (execute) await fs.writeFile(path.join(dir, 'force-preview.json'), JSON.stringify(preview, null, 2), { mode: 0o600 });
    return outcomes;
  } finally {
    if (lock) {
      await lock.close();
      await fs.unlink(lockPath);
    }
  }
}

async function restoreDocument({ dir, da, since, file, row, execute, creates, deletes, blockDeletes, previous, save }) {
  if (row.change === 'refused') return { status: 'refused', reason: row.reason };
  const deleting = row.change === 'deleted';
  if (deleting && !deletes) return { status: 'skip-delete', reason: 'enable --delete to apply a verified tombstone' };
  if (deleting && blockDeletes) return { status: 'refused', reason: 'Resolve conflicts and refusals before applying deletions' };
  let current = await da.read(file);
  const checkpoint = previous?.checkpoint;
  if (!deleting && current?.sha256 === row.sha256) {
    return { status: 'unchanged', previewNeeded: checkpoint?.id === current.id };
  }
  if (!current && deleting) return { status: 'unchanged', previewNeeded: !!checkpoint };
  if (!current && checkpoint && (checkpoint.before || !previous.retryCreate)) {
    return { status: 'conflict', reason: 'DA path is missing after a previous write attempt; check it before recreating' };
  }
  if (current) {
    if (!ID.test(current.id || '') || !ETAG.test(current.etag || '')) {
      return { status: 'refused', reason: 'DA document lacks an ID or strong ETag' };
    }
    const modified = Date.parse(current.modified);
    if (!sameRead(current, checkpoint?.before) && (!Number.isFinite(modified) || modified >= Math.floor(since / 1000) * 1000)) {
      return { status: 'conflict', reason: 'DA source changed at or after the switch (or has no date)' };
    }
    if (!/\.(html|json)$/.test(file)) return { status: 'refused', reason: 'DA cannot label a version of this file type' };
  }
  if (!execute) return { status: deleting ? 'delete' : current ? 'write' : 'create' };
  if (!current && !creates) return { status: 'refused', reason: 'Review missing paths and enable --create before creating files' };

  const body = deleting ? null : await readBody(dir, row);
  let versionUrl = checkpoint?.versionUrl;
  if (current && !sameRead(current, checkpoint?.before)) {
    versionUrl = await da.version(file, current, `Before Helix 6 rollback ${randomUUID()}`);
    const checked = await da.read(file);
    if (!sameRead(current, checked, true)) return { status: 'conflict', reason: 'DA source changed during versioning' };
    current = checked;
  }

  const id = current?.id ?? checkpoint?.id ?? randomUUID();
  await save({ checkpoint: { id, before: current, versionUrl } });
  if (deleting) await da.delete(file, current);
  else if (!await da.put(file, current, id, body, row.contentType)) {
    return { status: 'conflict', reason: 'DA rejected the write precondition' };
  }
  const checked = await da.read(file);
  if (deleting ? checked : checked?.id !== id || checked?.sha256 !== row.sha256) {
    throw new Error(`DA read-back differed for ${file}`);
  }
  return { status: deleting ? 'deleted' : 'written', previewNeeded: true };
}
