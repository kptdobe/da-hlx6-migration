import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { BACKENDS, applyDevVars, createClient, createMigrationClient, getObject, headObject, listSharded } from './storage.js';
import { scanSite, readDump, writeDump } from './dump.js';
import { classifyDa, classifyHlx6 } from './classify.js';
import { preflight } from './preflight.js';
import {
  analyzeDamImages, buildMigrationPlan, externalImageUrlPrefixes, hasStructuredContent, sourceImageUrlPrefixes,
} from './migration.js';
import { runMigration } from './migration-runner.js';
import { migrateProjectConfig } from './project-config.js';
import { createScope } from './scope.js';
import { createProgress, formatMigrationSummary } from './progress.js';
import { readOnlyClient, readOnlyFetch } from './production-dry-run.js';
import { normalizeIgnoredFolders, selectMigrationEntries } from './migration-selection.js';
import { createAwsAuth } from './aws-auth.js';
import { createMigrationLog } from './migration-log.js';
import { estimateExecution } from './time-estimate.js';
import { createDaTokenProvider } from './auth.js';
import { writeJsonFile } from './json-stream.js';
import {
  createSiteBackends, effectiveContentBusId, runCutover,
} from './cutover.js';

const SAMPLE = Object.freeze({
  org: 'kptdobe', daSite: 'sample-content-da', hlx6Site: 'sample-content-hlx6-migrated',
});
const ROLE_ARN = 'arn:aws:iam::118435662149:role/da-hlx6-migration';
const SAMPLE_DUMP = path.join('analysis', SAMPLE.org, SAMPLE.daSite, 'da');
const SITE = /^[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62}$/;
const USAGE = `Usage: node bin/migrate.js [options] <source-org/source-site> <target-org/target-site>

Listing-only dry-run by default; no content bodies or headers are fetched.
Without site arguments, uses the existing sample migration.
Execution uses a target-scoped migration role for the requested source and target.

Options:
      --dry-run           explicitly select read-only inventory (default)
      --full-validation   download source objects for full migration validation
  -x, --execute           execute migration (requires --refresh-source or --resume), then cut over:
                          pin the content bus, switch the content source to sourcebus and set
                          DA_SITE_BACKENDS to hlx6 (requires CLOUDFLARE_API_TOKEN); never cuts
                          over when source and target differ
      --no-cutover        with -x, migrate content only and print the manual cutover steps
      --role-arn          scoped migration role (default: MIGRATION_ROLE_ARN or shared role)
      --overwrite         allow writes to a nonempty target; writes still require -x
      --keep-existing     preserve objects authored on the target; skip matching DA paths and their history
      --keep-image-prefix keep images under this URL prefix (e.g. a DAM) as external references: not
                          uploaded during migration, and added to the target's
                          content.source.externalImageUrlPrefixes at cutover (repeatable)
      --intern-dam-images agree to copy DAM images not covered by a kept prefix into the media bus
  -e, --env-file          credentials/config file (default: .dev.vars)
      --source-dump       plan from a local DA dump instead of scanning live
      --ignore-folder     exclude a site folder and its history (repeatable; metadata reads required)
      --refresh-source    scan live; refresh --source-dump if provided
      --resume            execute a complete --source-dump after verifying live inventory
      --concurrency       download workers (1..64, default: 24)
      --listing-concurrency listing workers (1..32, default: 8)
  -o, --out               new JSON report path (default: timestamped file in analysis/<source-org>/<source-site>/)
  -h, --help`;

function summarizeInventory(entries, site, backend) {
  const summary = {
    content: { objects: 0, bytes: 0 },
    versionHistory: { objects: 0, bytes: 0 },
    trash: { objects: 0, bytes: 0 },
    internal: { objects: 0, bytes: 0 },
  };
  const classify = backend === 'da' ? classifyDa : classifyHlx6;
  const historyPrefix = backend === 'da' ? '/.da-versions/' : '/.versions/';
  for (const entry of entries) {
    const rel = entry.key.slice(site.length);
    const { kind } = classify(rel);
    let category;
    if (rel.startsWith(historyPrefix)) category = 'versionHistory';
    else if (kind === 'trash') category = 'trash';
    else if (['doc', 'sheet', 'media', 'folder'].includes(kind)) category = 'content';
    else category = 'internal';
    summary[category].objects += 1;
    summary[category].bytes += entry.size;
  }
  return summary;
}

function verifySourceInventory(saved, live) {
  const savedKeys = new Set(saved.map(({ key }) => key));
  const liveByKey = new Map(live.map((entry) => [entry.key, entry]));
  const changed = saved.filter((entry) => {
    const current = liveByKey.get(entry.key);
    // GET/HEAD HTTP dates have second precision; R2 listings include milliseconds.
    return !current || !entry.etag || !entry.lastModified
      || entry.etag !== current.etag || entry.size !== current.size
      || Math.floor(Date.parse(entry.lastModified) / 1000)
        !== Math.floor(Date.parse(current.lastModified) / 1000);
  });
  const added = live.filter(({ key }) => !savedKeys.has(key));
  if (savedKeys.size !== saved.length || changed.length || added.length) {
    throw new Error(`Source inventory does not match the snapshot: ${changed.length} changed/missing objects, ${added.length} added objects; use --refresh-source`);
  }
}

/**
 * Resolves a site's effective html2md externalImageUrlPrefixes from its config, profile and org config.
 * Missing or unreadable profile/org configs are treated as absent.
 */
async function readExternalImageUrlPrefixes(client, org, siteConfig) {
  const read = async (key) => {
    try {
      return JSON.parse((await getObject(client, 'helix-config-bus', key)).body.toString('utf8'));
    } catch (error) {
      if (['NoSuchKey', 'AccessDenied'].includes(error.name)) return null;
      throw error;
    }
  };
  const profile = await read(`orgs/${org}/profiles/${siteConfig.extends?.profile || 'default'}.json`);
  return externalImageUrlPrefixes(siteConfig, profile, await read(`orgs/${org}/config.json`));
}

function withAwsCredentialErrors(client) {
  return {
    async send(command) {
      try {
        return await client.send(command);
      } catch (error) {
        if (!['ExpiredToken', 'ExpiredTokenException'].includes(error.name)
          && !['ExpiredToken', 'ExpiredTokenException'].includes(error.code)) throw error;
        const source = process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
          ? 'the AWS environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN)'
          : `AWS profile "${process.env.AWS_PROFILE || 'default'}" in ~/.aws/credentials or its configured credential provider`;
        throw new Error(
          `AWS storage credentials have expired for ${source}. Use "Sign in with AWS / KLAM" in the UI, or retry the CLI to authenticate, then prepare again. These are AWS credentials, not your DA login; "Sign in with DA" does not refresh them.`,
          { cause: error },
        );
      }
    },
  };
}

export async function migrateCli(args, {
  createReadClient = createClient,
  createWriteClient = createMigrationClient,
  tokenProvider = createDaTokenProvider(),
  fetchImpl = fetch,
  progress: suppliedProgress,
  awsAuth: suppliedAwsAuth,
} = {}) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      execute: { type: 'boolean', short: 'x' },
      'dry-run': { type: 'boolean' },
      'full-validation': { type: 'boolean' },
      'role-arn': { type: 'string' },
      overwrite: { type: 'boolean' },
      'keep-existing': { type: 'boolean' },
      'keep-image-prefix': { type: 'string', multiple: true },
      'intern-dam-images': { type: 'boolean' },
      'no-cutover': { type: 'boolean' },
      'env-file': { type: 'string', short: 'e', default: '.dev.vars' },
      'refresh-source': { type: 'boolean' },
      resume: { type: 'boolean' },
      'source-dump': { type: 'string' },
      'ignore-folder': { type: 'string', multiple: true },
      concurrency: { type: 'string', default: '24' },
      'listing-concurrency': { type: 'string', default: '8' },
      out: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return undefined;
  }
  if (positionals.length !== 0 && positionals.length !== 2) {
    throw new Error('Expected source-org/source-site and target-org/target-site');
  }
  const [source = `${SAMPLE.org}/${SAMPLE.daSite}`, target = `${SAMPLE.org}/${SAMPLE.hlx6Site}`] = positionals;
  if (!SITE.test(source) || !SITE.test(target)) throw new Error('Invalid source or target: expected org/site');
  if (values.execute && values['dry-run']) throw new Error('--execute and --dry-run cannot be combined');
  if (values.overwrite && values['keep-existing']) throw new Error('--overwrite and --keep-existing cannot be combined');
  if (values.resume && (!values.execute || !values['source-dump'] || values['refresh-source'])) {
    throw new Error('--resume requires --execute and --source-dump, and cannot be combined with --refresh-source');
  }
  if (values['no-cutover'] && !values.execute) throw new Error('--no-cutover requires --execute');
  const keptImagePrefixes = [...new Set(values['keep-image-prefix'] || [])];
  if (keptImagePrefixes.some((prefix) => !/^https?:\/\/[^/\s*]+\/[^\s*]*$/.test(prefix))) {
    throw new Error('--keep-image-prefix must be an absolute http(s) URL with a path, e.g. https://www.example.com/content/dam/');
  }
  if (values.execute && !values['refresh-source'] && !values.resume) {
    throw new Error('Execution requires --refresh-source or --resume with a complete --source-dump');
  }
  const concurrency = Number(values.concurrency);
  const ignoredFolders = normalizeIgnoredFolders(values['ignore-folder']);
  const listingConcurrency = Number(values['listing-concurrency']);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64
    || !Number.isInteger(listingConcurrency) || listingConcurrency < 1 || listingConcurrency > 32) {
    throw new Error('Download concurrency must be 1..64; listing concurrency must be 1..32');
  }
  const [daOrg, daSite] = source.split('/');
  const [org, hlx6Site] = target.split('/');
  const execute = Boolean(values.execute);
  const fullValidation = execute || Boolean(values['full-validation']);
  if (!fullValidation && values['source-dump'] && values['refresh-source']) {
    throw new Error('Refreshing a source dump requires --full-validation');
  }
  let scope = Object.freeze({
    org, daOrg, daSite, hlx6Site, write: Object.freeze([]),
  });
  const sourceDump = values['source-dump'] || (execute && !positionals.length ? SAMPLE_DUMP : undefined);
  const startedAt = new Date().toISOString();
  const out = values.out || path.join('analysis', daOrg, daSite,
    `migration-${daOrg}-${daSite}-to-${org}-${hlx6Site}-${startedAt.replaceAll(':', '-')}.json`);
  await fs.mkdir(path.dirname(out), { recursive: true });
  const reportFile = await fs.open(out, 'wx', 0o600);
  let activityLog;
  try {
    activityLog = createMigrationLog(out);
  } catch (error) {
    await reportFile.close();
    throw error;
  }
  const progress = createProgress({ delegate: suppliedProgress, onEvent: (event) => activityLog.write(event) });
  // Cutover only applies to in-place migrations: it would route the target to HLX6 while
  // authors still edit a different DA source site.
  const crossSite = source !== target;
  const cutover = crossSite
    ? { status: 'skipped', reason: 'source-differs-from-target' }
    : { status: values['no-cutover'] ? 'skipped' : 'pending' };
  const report = {
    source, target, dryRun: !execute, overwrite: Boolean(values.overwrite),
    keepExisting: Boolean(values['keep-existing']), startedAt,
    ...(values.execute && { cutover }),
    activityLog: { directory: activityLog.directory, format: 'jsonl', maxFileBytes: activityLog.maxFileBytes },
    resume: Boolean(values.resume),
    validation: fullValidation ? 'full' : 'inventory',
    concurrency, listingConcurrency, retryMode: 'adaptive', blockers: [], warnings: [],
    ignoredFolders, excluded: [], folderExclusionMetadataReads: 0,
    ...(!fullValidation && { skippedChecks: [
      { id: 'orphan-versions', reason: 'Requires source object identity metadata; inventory does not fetch headers' },
      { id: 'migration-plan', reason: 'Requires document metadata and audit/version bodies; use --full-validation' },
      { id: 'destination-ownership', reason: 'Requires migration hashes and target ownership metadata' },
      { id: 'external-images', reason: 'API-compatible image upload selection requires parsing HTML bodies' },
      { id: 'dam-images', reason: 'DAM image detection requires parsing HTML bodies; use --full-validation before execution' },
      { id: 'project-config', reason: 'Project config comparison is part of --full-validation' },
      { id: 'da-url-rewrites', reason: 'Same-site DA URL discovery requires source bodies and project config; use --full-validation' },
    ] }),
  };
  try {
    activityLog.write({ type: 'run', status: 'started', source, target, dryRun: !execute, validation: report.validation, ignoredFolders });
    progress.log(`Activity logs: ${activityLog.directory} (follow current.jsonl; rotation at ${activityLog.maxFileBytes} bytes)`);
    progress.summary(`${execute ? 'EXECUTE' : 'DRY RUN; remote writes disabled'}; validation=${report.validation}; downloads=${fullValidation ? concurrency : 'disabled'}; listing=${listingConcurrency}; adaptive retries`, {
      org: daOrg, repo: daSite, bucket: BACKENDS.da.bucket,
    }, { org, repo: hlx6Site, bucket: BACKENDS.hlx6.bucket });
    applyDevVars(await progress.run('Loading credentials (not logged)', () => fs.readFile(values['env-file'], 'utf8')));
    const awsAuth = suppliedAwsAuth || createAwsAuth();
    const roleArn = values['role-arn'] || process.env.MIGRATION_ROLE_ARN || ROLE_ARN;
    if (execute && !/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/.test(roleArn)) {
      throw new Error('Execution requires a valid IAM migration role ARN');
    }
    if (execute && !['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_DEF_URL'].every((key) => process.env[key])) {
      throw new Error('Execution requires read-only R2 credentials in the selected env file');
    }
    if (execute && crossSite) progress.log('Cutover disabled: source and target differ');
    const siteBackends = execute && cutover.status === 'pending'
      ? createSiteBackends({ token: process.env.CLOUDFLARE_API_TOKEN, fetchImpl }) : undefined;
    let hlxClient = readOnlyClient(withAwsCredentialErrors(createReadClient('hlx6', {
      retryMode: 'adaptive', credentials: awsAuth.credentials,
    })));
    const targetConfig = await progress.run('Reading target site config', () => getObject(hlxClient,
      'helix-config-bus', `orgs/${org}/sites/${hlx6Site}.json`));
    const config = JSON.parse(targetConfig.body.toString('utf8'));
    let targetContentBusId = effectiveContentBusId(config.content);
    const imagePrefixes = {
      target: await progress.run('Reading target image config', () => readExternalImageUrlPrefixes(hlxClient, org, config)),
      source: [],
      hlx6: sourceImageUrlPrefixes(config),
    };
    try {
      const sourceConfig = await progress.run('Reading source site config', () => getObject(hlxClient,
        'helix-config-bus', `orgs/${daOrg}/sites/${daSite}.json`));
      const sourceSiteConfig = JSON.parse(sourceConfig.body.toString('utf8'));
      const sourceContent = sourceSiteConfig.content;
      report.sourceContentBusId = effectiveContentBusId(sourceContent);
      if (sourceContent?.fixedContentBusId === true) {
        targetContentBusId = report.sourceContentBusId;
        progress.log('Source fixedContentBusId=true: using source contentBusId for the target migration scope');
      }
      imagePrefixes.source = await progress.run('Reading source image config', () => readExternalImageUrlPrefixes(hlxClient, daOrg, sourceSiteConfig));
      imagePrefixes.hlx6.push(...sourceImageUrlPrefixes(sourceSiteConfig));
    } catch (error) {
      if (execute) throw new Error(`Execution requires a readable source site config: ${error.message}`, { cause: error });
      if (!['NoSuchKey', 'AccessDenied'].includes(error.name)) throw error;
      report.sourceConfigWarning = `Source content bus ID unavailable: ${error.name}`;
      progress.log(report.sourceConfigWarning);
    }
    const validTargetContentBusId = typeof targetContentBusId === 'string'
      && /^[0-9a-f]{32,64}$/.test(targetContentBusId);
    if (execute && !validTargetContentBusId) throw new Error('Execution requires a valid target content bus ID');
    if (validTargetContentBusId) report.targetContentBusId = targetContentBusId;
    progress.log(`Target: org=${org}; repo=${hlx6Site}; contentBusId=${report.targetContentBusId || 'unknown (missing or invalid)'}; sourceUrl=${config.content?.source?.url || 'unknown (not configured)'}`);
    progress.log(`Source: org=${daOrg}; repo=${daSite}; contentBusId=${report.sourceContentBusId || 'unknown (not accessible)'}`);
    // Images under these prefixes stay external references: not uploaded by the migration, and
    // written to content.source.externalImageUrlPrefixes at cutover so HLX6 keeps them on saves.
    report.imageUrlPrefixes = {
      html2md: [...new Set([...imagePrefixes.source, ...imagePrefixes.target])],
      hlx6: [...new Set(imagePrefixes.hlx6)],
      decided: keptImagePrefixes,
    };
    report.externalImageUrlPrefixes = [...new Set(Object.values(report.imageUrlPrefixes).flat())];
    if (report.externalImageUrlPrefixes.length) {
      progress.log(`Kept image prefixes: ${JSON.stringify(report.externalImageUrlPrefixes)} (DA features.html2md: ${JSON.stringify(report.imageUrlPrefixes.html2md)}; HLX6 content.source: ${JSON.stringify(report.imageUrlPrefixes.hlx6)}; --keep-image-prefix: ${JSON.stringify(keptImagePrefixes)}); matching images are not uploaded`);
    }
    const targetEntries = await listSharded(hlxClient, BACKENDS.hlx6.bucket, `${target}/`, {
      concurrency: listingConcurrency, onProgress: progress.onProgress,
    });
    report.targetObjects = targetEntries.length;
    report.targetFiles = targetEntries.filter(({ key }) => !key.endsWith('/')
      && classifyHlx6(key.slice(target.length)).kind !== 'folder').length;
    report.targetBytes = targetEntries.reduce((total, entry) => total + entry.size, 0);
    report.targetSummary = summarizeInventory(targetEntries, target, 'hlx6');
    for (const [category, { objects, bytes }] of Object.entries(report.targetSummary)) {
      progress.log(`Target ${category}: ${objects} objects; ${bytes} stored bytes`);
    }
    if (targetEntries.length) {
      const description = values['keep-existing']
        ? `HLX6 target contains objects under ${BACKENDS.hlx6.bucket}/${target}/; --keep-existing preserves objects authored on the target`
        : `HLX6 target contains objects under ${BACKENDS.hlx6.bucket}/${target}/; execution requires --overwrite or --keep-existing`;
      report.warnings.push({
        id: 'target-exists', severity: 'warning', description, count: targetEntries.length,
        items: targetEntries.map(({ key }) => key),
      });
      progress.log(`Warning: ${description}`);
      if (execute && !values.overwrite && !values['keep-existing']) throw new Error(description);
    }
    if (execute) {
      scope = createScope({
        org, daOrg, daSite, hlx6Site,
        daContentBusId: report.sourceContentBusId, hlx6ContentBusId: report.targetContentBusId,
      });
      report.roleArn = roleArn;
      hlxClient = withAwsCredentialErrors(createWriteClient(scope, roleArn, BACKENDS.hlx6.region, {
        credentials: awsAuth.credentials,
      }));
      progress.log(`Execution scope: source=${source}; target=${target}; role=${roleArn}; content writes=${scope.write[0].prefix}`);
    }
    const apiToken = fullValidation
      ? await progress.run('Obtaining DA auth token (not logged)', () => tokenProvider({ log: progress.log })) : undefined;
    const selectEntries = (client, onExcluded = (entry) => report.excluded.push(entry)) => async (listed) => {
      if (!listed.length || listed.some((entry) => !entry.key.startsWith(`${source}/`))) {
        throw new Error('Source is empty or contains keys outside the requested DA site');
      }
      return selectMigrationEntries(listed, {
        source, ignoredFolders, concurrency, onProgress: progress.onProgress,
        readMetadata: async (key) => {
          if (!client) throw new Error(`Source dump lacks metadata required for folder exclusions: ${key}`);
          report.folderExclusionMetadataReads += 1;
          return (await headObject(client, BACKENDS.da.bucket, key)).metadata;
        },
        onExcluded: (entry) => {
          onExcluded(entry);
          progress.onProgress({ phase: 'Excluding source entries', ...entry, status: entry.reason });
        },
      });
    };
    let entries;
    if (values['refresh-source'] || !sourceDump) {
      const daClient = readOnlyClient(createReadClient('da', {
        devVarsPath: values['env-file'], retryMode: 'adaptive',
      }));
      if (fullValidation) {
        const tmpRoot = path.resolve('tmp');
        await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 });
        const downloadDir = await fs.mkdtemp(path.join(tmpRoot, `da-migration-${daOrg}-${daSite}-`));
        report.sourceDump = downloadDir;
        report.sourceSnapshotComplete = false;
        progress.log(`Downloaded source files: ${downloadDir} (retained locally)`);
        entries = await scanSite({
          client: daClient, backend: 'da', bucket: BACKENDS.da.bucket, org: daOrg, site: daSite,
          concurrency, listingConcurrency, onProgress: progress.onProgress, outDir: downloadDir,
          selectEntries: selectEntries(daClient), snapshotMetadata: { ignoredFolders },
        });
        report.sourceSnapshotComplete = true;
        if (sourceDump) await progress.run('Saving source snapshot', () => writeDump(sourceDump, entries, {
          onProgress: progress.onProgress, snapshotMetadata: { ignoredFolders },
        }));
      } else {
        entries = await selectEntries(daClient)(await listSharded(daClient, BACKENDS.da.bucket, `${source}/`, {
          concurrency: listingConcurrency, onProgress: progress.onProgress,
        }));
      }
    } else {
      report.sourceDump = path.resolve(sourceDump);
      entries = await readDump(sourceDump, {
        onProgress: progress.onProgress, withBodies: fullValidation, concurrency,
        requireComplete: Boolean(values.resume),
        selectEntries: async (listed) => {
          const selected = await selectEntries()(listed);
          if (values.resume) {
            await progress.run('Verifying source snapshot against live DA inventory', async () => {
              const daClient = readOnlyClient(createReadClient('da', {
                devVarsPath: values['env-file'], retryMode: 'adaptive',
              }));
              const live = await selectEntries(daClient, () => {})(await listSharded(daClient,
                BACKENDS.da.bucket, `${source}/`, {
                  concurrency: listingConcurrency, onProgress: progress.onProgress,
                }));
              verifySourceInventory(selected, live);
              report.sourceInventoryVerified = true;
            });
          }
          return selected;
        },
        validateSnapshot: (snapshot) => {
          if (snapshot.ignoredFolders?.some((folder) => !ignoredFolders.some((parent) => folder === parent || folder.startsWith(`${parent}/`)))) {
            throw new Error('Source snapshot omits folders not ignored by this run; use --refresh-source');
          }
        },
      });
      if (values.resume) report.sourceSnapshotComplete = true;
    }
    for (const { key } of report.excluded) {
      progress.log(`SKIPPED ignored-folder: ${key}`);
    }
    if (fullValidation) {
      entries = entries.map((entry) => {
        const rel = `/${entry.key.slice(source.length + 1)}`;
        return {
          ...entry, rel, path: undefined, docId: undefined, versionId: undefined, trashedKind: undefined,
          ...classifyDa(rel),
        };
      });
    }
    report.sourceObjects = entries.length;
    report.sourceBytes = entries.reduce((total, entry) => total + entry.size, 0);
    report.sourceSummary = summarizeInventory(entries, source, 'da');
    for (const [category, { objects, bytes }] of Object.entries(report.sourceSummary)) {
      progress.log(`Source ${category}: ${objects} objects; ${bytes} stored bytes`);
    }
    if (!fullValidation) {
      entries = entries.map(({ key, size, etag, lastModified }) => {
        const rel = `/${key.slice(source.length + 1)}`;
        return { key, size, etag, lastModified, rel, ...classifyDa(rel) };
      });
      report.inventory = { source: entries, target: targetEntries, sizeUnit: 'stored bytes' };
      report.preflight = await progress.run('Checking listing-based paths only', () => preflight(entries));
      report.preflight.scope = 'paths-only';
      report.preflight.checks = report.preflight.checks.filter(({ id }) => id !== 'orphan-versions');
      report.warnings.push(...report.preflight.checks.filter((check) => check.severity === 'warning' && check.count));
      progress.log(`Source inventory: ${report.sourceObjects} objects; ${report.sourceBytes} stored bytes`);
      progress.log(`Target inventory: ${report.targetObjects} objects; ${report.targetBytes} stored bytes`);
      for (const path of report.preflight.checks.find(({ id }) => id === 'unsupported-extensions').items) {
        progress.log(`SKIPPED unsupported-extension: ${source}${path}`);
      }
      for (const { id, reason } of report.skippedChecks) progress.log(`SKIPPED ${id}: ${reason}`);
      if (!report.preflight.ok) throw new Error('Source path checks have blockers; see inventory report');
      return report;
    }
    report.preflight = await progress.run('Checking source preflight', () => preflight(entries));
    if (!report.preflight.ok) throw new Error('Source preflight has blocking checks; see report');
    const plan = await progress.run('Building migration plan', () => buildMigrationPlan(entries, scope, { onProgress: progress.onProgress }));
    let structuredContent;
    if (hasStructuredContent(plan.objects)) {
      const sc = await import('./structured-content.js');
      structuredContent = await progress.run('Converting structured content', () => sc.applyStructuredContent(plan, scope));
      report.structuredContent = structuredContent.summary;
      report.warnings.push(...structuredContent.warnings);
      progress.log(`Structured content: ${structuredContent.summary.schemas} schemas; ${structuredContent.summary.documents} documents; ${structuredContent.summary.trash} trash; ${structuredContent.summary.versions} versions; ${structuredContent.failures.length} failed`);
      for (const { key, error } of structuredContent.failures) progress.log(`FAILED sc-conversion: ${key}: ${error}`);
      if (structuredContent.failures.length) {
        throw new Error(`Structured content conversion failed for ${structuredContent.failures.length} object(s); see report structuredContent.failures`);
      }
      structuredContent.transformRows = sc.editorPathTransform({
        scope, documentFolders: structuredContent.documentFolders, daConfigToken: apiToken,
        fetchImpl: execute ? fetchImpl : readOnlyFetch(fetchImpl),
      });
    }
    report.excluded.push(...plan.excluded);
    report.warnings.push(...plan.warnings);
    report.urlRewrites = plan.urlRewrites;
    report.plannedObjects = plan.objects.map(({ key, sourceKey, kind }) => ({ key, sourceKey, kind }));
    progress.log(`Plan: ${plan.objects.length} objects; ${plan.excluded.length} excluded; ${plan.warnings.length} warnings`);
    for (const { key, kind, reason = kind } of plan.excluded) {
      progress.log(`SKIPPED ${reason}: ${key}`);
    }
    for (const failure of plan.warnings.find(({ id }) => id === 'malformed-audit-records')?.items || []) {
      progress.log(`SKIPPED malformed-audit-record: ${failure.key}:${failure.line}: ${failure.error}`);
    }
    const configOptions = {
      scope, daConfigToken: apiToken, configToken: apiToken, onProgress: progress.onProgress,
      fetchImpl: execute ? fetchImpl : readOnlyFetch(fetchImpl),
      transformRows: structuredContent?.transformRows,
    };
    report.projectConfig = await progress.run('Checking project config conflicts', () => migrateProjectConfig(configOptions));
    report.warnings.push(...(report.projectConfig.warnings || []));
    // DAM gate: DAM-hosted images must stay external (kept prefix) or be interned by decision.
    const damGroups = analyzeDamImages(plan.objects, { org, site: hlx6Site, keptPrefixes: report.externalImageUrlPrefixes });
    const uncoveredDam = damGroups.filter(({ uncoveredUrls }) => uncoveredUrls);
    report.damImages = {
      decision: uncoveredDam.length ? (values['intern-dam-images'] ? 'intern' : 'required') : (damGroups.length ? 'keep' : 'none'),
      groups: damGroups,
    };
    for (const { prefix, urls, uncoveredUrls, sourceKeys } of damGroups) {
      progress.log(`DAM images: ${prefix}: ${urls} URL(s) on ${sourceKeys} object(s); ${uncoveredUrls ? `${uncoveredUrls} not covered by a kept prefix` : 'kept unchanged'}`);
    }
    if (uncoveredDam.length && !values['intern-dam-images']) {
      const prefixes = uncoveredDam.map(({ prefix }) => prefix);
      throw new Error(`DAM images found that HLX6 would copy into the media bus (${uncoveredDam.map(({ prefix, uncoveredUrls }) => `${prefix}: ${uncoveredUrls} URL(s)`).join('; ')}). Decide before migrating: keep them as DAM references with ${prefixes.map((prefix) => `--keep-image-prefix ${prefix}`).join(' ')} (added to content.source.externalImageUrlPrefixes at cutover), or copy them into the media bus with --intern-dam-images. See report damImages.`);
    }
    if (uncoveredDam.length) {
      report.warnings.push({
        id: 'dam-images-interned', severity: 'warning',
        description: 'DAM images not covered by a kept prefix are copied into the media bus by decision (--intern-dam-images)',
        count: uncoveredDam.reduce((total, { uncoveredUrls }) => total + uncoveredUrls, 0), items: uncoveredDam,
      });
    }
    report.imageErrors = [];
    report.uploadedImageUrls = [];
    report.reusedImageUrls = [];
    report.imageMappings = [];
    report.statuses = [];
    report.results = [];
    const result = await progress.run(execute ? 'Running migration' : 'Inspecting target and planning images', () => runMigration(plan, {
      client: hlxClient, scope, execute, overwrite: values.overwrite, keepExisting: values['keep-existing'],
      mediaToken: apiToken, daSourceToken: apiToken, fetchImpl: configOptions.fetchImpl,
      onProgress: (event) => {
        if (event.phase === 'Checking destination conflicts' && event.key && event.status) {
          report.statuses.push({ key: event.key, status: event.status });
        }
        if (event.phase === 'Writing target objects' && event.key && event.status) {
          report.results.push({ key: event.key, status: event.status, kind: event.kind });
        }
        if (event.phase === 'Uploading images') report.imageCandidates = event.total;
        progress.onProgress(event);
      },
      onImageError: (failure) => report.imageErrors.push(failure),
      onImageUploaded: (url) => report.uploadedImageUrls.push(url),
      onImageReused: (url) => report.reusedImageUrls.push(url),
      onImageMapped: (mapping) => report.imageMappings.push(mapping),
      externalImageUrlPrefixes: report.externalImageUrlPrefixes,
      transformObject: structuredContent?.transformObject,
    }));
    report.objects = result.objects;
    report.keptObjects = result.keptObjects;
    if (result.ignoredTargetObjects?.length) {
      report.warnings.push({
        id: 'ignored-target-audit-logs', severity: 'warning',
        description: 'Target audit logs of documents not in the migration (e.g. created with the site) were left unchanged',
        count: result.ignoredTargetObjects.length, items: result.ignoredTargetObjects,
      });
      progress.log(`Ignored ${result.ignoredTargetObjects.length} unplanned target audit log(s) of unknown documents; see report warnings`);
    }
    report.imageUrls = result.imageUrls;
    report.uploadedImageUrls = result.uploadedImageUrls || [];
    report.reusedImageUrls = result.reusedImageUrls || [];
    report.imageMappings = result.imageMappings || [];
    report.imageErrors = result.imageErrors;
    report.externalPrefixImageUrls = result.externalPrefixImageUrls || [];
    if (report.externalImageUrlPrefixes.length) {
      const description = `Images matching ${report.externalImageUrlPrefixes.join(', ')} are kept unchanged. HLX6 keeps them on saves and previews only if they are in the target's content.source.externalImageUrlPrefixes; the cutover adds them (re-run bin/cutover.js with --keep-image-prefix when the cutover is skipped)`;
      report.warnings.push({
        id: 'external-image-url-prefixes', severity: 'warning', description,
        count: report.externalPrefixImageUrls.length || report.externalImageUrlPrefixes.length,
        prefixes: report.externalImageUrlPrefixes, items: report.externalPrefixImageUrls,
      });
      progress.log(`Warning: externalImageUrlPrefixes set; ${report.externalPrefixImageUrls.length} image URL(s) kept unchanged; see report externalPrefixImageUrls`);
    }
    report.urlRewrites = result.urlRewrites;
    report.statuses = [...result.statuses].map(([key, status]) => ({ key, status }));
    report.results = result.results;
    if (execute && report.projectConfig.status === 'planned') {
      report.projectConfig = await progress.run('Migrating project config', () => migrateProjectConfig({ ...configOptions, execute: true }));
    }
    progress.log(`Project config: ${report.projectConfig.status}`);
    progress.log(`Objects: ${result.objects}; kept existing/skipped history: ${result.keptObjects}; image candidates: ${result.imageUrls.length}; reused: ${report.reusedImageUrls.length}; uploaded: ${report.uploadedImageUrls.length}; failed URLs retained: ${report.imageErrors.length}`);
    if (siteBackends) {
      await runCutover({
        org, site: hlx6Site, token: apiToken, kv: siteBackends, expectedContentBusId: report.targetContentBusId,
        externalImageUrlPrefixes: report.externalImageUrlPrefixes, execute: true, fetchImpl, run: progress.run, log: progress.log, state: report.cutover,
      });
    }
  } catch (error) {
    report.blockers.push(error.message);
    if (error.storageError) report.storageError = error.storageError;
    progress.onProgress({ phase: 'Migration', status: 'blocked', error: error.message, stack: error.stack, key: error.storageError?.key });
    progress.log(`Blocked: ${error.message}`);
  } finally {
    if (report.imageErrors?.length) {
      report.warnings ||= [];
      report.warnings.push({
        id: 'image-upload-errors', severity: 'warning',
        description: 'Failed image fetches/uploads retained their references, with same-site DA URLs rewritten to the source API',
        count: report.imageErrors.length, items: report.imageErrors,
      });
    }
    report.finishedAt = new Date().toISOString();
    if (Number.isFinite(report.sourceObjects)) {
      try {
        report.timeEstimate = estimateExecution({ objects: report.sourceObjects, images: report.imageUrls?.length });
      } catch (error) {
        progress.log(`Time estimate unavailable: ${error.message}`);
      }
    }
    try {
      await writeJsonFile(reportFile, report).catch((error) => {
        progress.onProgress({ phase: 'Saving migration report', status: 'failed', error: error.message, stack: error.stack });
        throw error;
      });
      if (report.imageErrors?.length) progress.log(`Image errors: ${report.imageErrors.length}; see report for retained or rewritten source URLs`);
      progress.log(`Report: ${out}`);
      progress.log(formatMigrationSummary(report));
      activityLog.write({ type: 'run', status: report.blockers.length ? 'blocked' : 'completed', report: path.resolve(out) });
    } finally {
      try {
        await reportFile.close();
      } finally {
        try { progress.close(); } finally { activityLog.close(); }
      }
    }
  }
  return report;
}