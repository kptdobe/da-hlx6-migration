import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import processQueue from '@adobe/helix-shared-process-queue';
import { listAll, headObject, putObject } from './storage.js';
import { collectExternalImageUrls, collectImageUrls, rewriteImageUrls } from './migration.js';
import { uploadImage } from './media-upload.js';
import { rewriteDaBody, rewriteDaUrls } from './da-urls.js';
import { classifyHlx6 } from './classify.js';

const SOURCE_BUCKET = 'helix-source-bus';
const IMAGE_CONCURRENCY = 4;
const WRITE_CONCURRENCY = 8;

function sha256(body) {
  return createHash('sha256').update(body).digest('hex');
}

function ownerMetadata(object) {
  return object.kind === 'version'
    ? ['da-version-id', object.metadata['da-version-id']]
    : ['da-id', object.metadata['da-id']];
}

function belongsToMigration(head, object) {
  const [key, value] = ownerMetadata(object);
  return Boolean(value)
    && head.metadata?.[key] === value
    && head.metadata?.['da-source-sha256'] === sha256(object.body);
}

const SKIPPED_STATUSES = new Set(['kept', 'kept-history']);
const HISTORY_KINDS = new Set(['version', 'audit']);

function objectDocId(object) {
  return object.docId ?? object.metadata?.['doc-id'];
}

export async function inspectDestination(client, scope, objects, {
  overwrite = false, keepExisting = false, requireEmpty = false, onProgress = () => {}, onIgnored = () => {},
} = {}) {
  if (overwrite && keepExisting) throw new Error('--overwrite and --keep-existing cannot be combined');
  const prefix = `${scope.org}/${scope.hlx6Site}/`;
  const listed = await listAll(client, SOURCE_BUCKET, prefix, { onProgress });
  const planKeys = new Set(objects.map((object) => object.key));
  const planDocIds = new Set(objects.map(objectDocId).filter(Boolean));
  // HLX6 site creation leaves audit logs of its own documents; they cannot collide with planned keys.
  const ignored = listed.filter(({ key }) => {
    if (planKeys.has(key)) return false;
    const target = classifyHlx6(`/${key.slice(prefix.length)}`);
    return target.kind === 'audit' && !planDocIds.has(target.docId);
  });
  if (ignored.length) onIgnored(ignored.map(({ key }) => key));
  const ignoredKeys = new Set(ignored.map(({ key }) => key));
  const existing = listed.filter(({ key }) => !ignoredKeys.has(key));
  if (requireEmpty && existing.length && !overwrite && !keepExisting) {
    throw new Error(`HLX6 target contains objects under ${SOURCE_BUCKET}/${prefix}; execution requires --overwrite or --keep-existing`);
  }
  const unexpected = existing.filter((object) => !planKeys.has(object.key));
  if (unexpected.length && !keepExisting) {
    throw new Error(`Destination contains unplanned objects; refusing to write: ${unexpected.map((object) => object.key).join(', ')}`);
  }

  const existingKeys = new Set(existing.map((object) => object.key));
  const statuses = new Map();
  const progress = (object) => onProgress({
    phase: 'Checking destination conflicts', completed: statuses.size, total: objects.length,
    key: object.key, sourceKey: object.sourceKey, kind: object.kind, status: statuses.get(object.key),
  });
  onProgress({ phase: 'Checking destination conflicts', completed: 0, total: objects.length });
  for (const object of objects) {
    if (!existingKeys.has(object.key)) {
      statuses.set(object.key, 'planned');
      progress(object);
      continue;
    }
    if (overwrite) {
      statuses.set(object.key, 'overwrite');
      progress(object);
      continue;
    }
    const head = await headObject(client, SOURCE_BUCKET, object.key);
    if (!belongsToMigration(head, object)) {
      // Objects without migration provenance were authored on HLX6 and are preserved as-is.
      if (keepExisting && !head.metadata?.['da-source-sha256']) {
        statuses.set(object.key, 'kept');
        progress(object);
        continue;
      }
      throw new Error(`Destination key exists but is not an identical migration object: ${object.key}`);
    }
    statuses.set(object.key, 'exists');
    progress(object);
  }
  if (keepExisting) {
    const keptDocIds = new Set(objects
      .filter((object) => statuses.get(object.key) === 'kept' && !HISTORY_KINDS.has(object.kind))
      .map(objectDocId).filter(Boolean));
    for (const object of objects) {
      if (HISTORY_KINDS.has(object.kind) && statuses.get(object.key) !== 'kept'
        && keptDocIds.has(objectDocId(object))) {
        statuses.set(object.key, 'kept-history');
        progress(object);
      }
    }
  }
  return statuses;
}

/**
 * Returns plan objects to migrate, omitting kept target objects and their DA history.
 * @param {object[]} objects Planned objects.
 * @param {Map<string,string>} statuses Destination statuses from inspectDestination().
 * @returns {object[]} Objects still part of the migration.
 */
export function activeObjects(objects, statuses) {
  return objects.filter((object) => !SKIPPED_STATUSES.has(statuses.get(object.key)));
}

/**
 * Lists image URLs kept unchanged because they match the site's `externalImageUrlPrefixes`.
 * @param {object[]} objects Plan objects.
 * @param {string[]} prefixes Configured prefixes.
 * @returns {{url: string, prefix: string, sourceKeys: string[]}[]} Matching URLs.
 */
export function collectExternalPrefixImageUrls(objects, prefixes) {
  if (!prefixes.length) return [];
  return collectMatchingImageUrls(objects, (url) => prefixes.some((prefix) => url.startsWith(prefix)))
    .map(({ url, sourceKeys }) => ({ url, prefix: prefixes.find((prefix) => url.startsWith(prefix)), sourceKeys }));
}

function collectMatchingImageUrls(objects, matches) {
  const references = new Map();
  objects.filter((object) => object.contentType === 'text/html').forEach((object) => {
    collectImageUrls(object.body.toString('utf8')).filter(matches).forEach((url) => {
      if (!references.has(url)) references.set(url, new Set());
      references.get(url).add(object.sourceKey || object.key);
    });
  });
  return [...references].map(([url, keys]) => ({ url, sourceKeys: [...keys] }));
}

function collectImageReferences(objects, scope, onProgress, externalPrefixes) {
  const references = new Map();
  const htmlObjects = objects.filter((object) => object.contentType === 'text/html');
  onProgress({ phase: 'Collecting image references', completed: 0, total: htmlObjects.length });
  htmlObjects.forEach((object, index) => {
    const imageUrls = collectExternalImageUrls(object.body.toString('utf8'), scope.org, scope.hlx6Site, externalPrefixes);
    imageUrls.forEach((url) => {
      if (!references.has(url)) references.set(url, new Set());
      references.get(url).add(object.sourceKey || object.key);
    });
    onProgress({
      phase: 'Collecting image references', completed: index + 1, total: htmlObjects.length,
      key: object.key, sourceKey: object.sourceKey, kind: object.kind, status: 'scanned', imageUrls,
    });
  });
  return references;
}

async function prepareImages(objects, {
  client, scope, mediaToken, daSourceToken, fetchImpl, onProgress, onImageError, onImageUploaded, onImageReused, onImageMapped,
  externalPrefixes,
}) {
  const references = collectImageReferences(objects, scope, onProgress, externalPrefixes);
  const urls = [...references.keys()];
  if (urls.length && !mediaToken) {
    throw new Error(`Images require an API token (${urls.length} distinct URL(s))`);
  }
  if (urls.length && !scope.hlx6ContentBusId) {
    throw new Error('Image reuse requires a target content bus ID');
  }
  const sourceImages = new Map(objects
    .filter((object) => object.sourceKey && object.contentType?.startsWith('image/'))
    .map((object) => [object.sourceKey, object]));
  const mediaCache = new Map();
  const replacements = new Map();
  const imageErrors = [];
  const uploadedImageUrls = [];
  const reusedImageUrls = [];
  const imageMappings = [];
  let completed = 0;
  const total = urls.length;
  const progress = (key, status, extra) => onProgress({
    phase: 'Uploading images', completed, total,
    reused: reusedImageUrls.length, uploaded: uploadedImageUrls.length, failed: imageErrors.length,
    ...(key && { key, status }), ...extra,
  });
  progress();
  const apiUrl = `https://api.aem.live/${scope.org}/sites/${scope.hlx6Site}/media/`;
  await processQueue([...urls], async (url) => {
    let status;
    let mapping;
    progress(url, 'started');
    try {
      const parsed = new URL(url);
      const sourceImage = parsed.origin === 'https://content.da.live'
        ? sourceImages.get(decodeURIComponent(parsed.pathname.slice(1))) : undefined;
      const uploaded = await uploadImage(url, {
        apiUrl, mediaToken, daSourceToken, fetchImpl, client, scope, sourceImage, mediaCache,
      });
      replacements.set(url, uploaded.relativeUrl);
      if (uploaded.reused) {
        status = 'reused';
        reusedImageUrls.push(url);
        onImageReused(url);
      } else {
        status = 'uploaded';
        uploadedImageUrls.push(url);
        onImageUploaded(url);
      }
      mapping = {
        url, mediaUrl: uploaded.uri, relativeUrl: uploaded.relativeUrl, status,
        contentType: uploaded.contentType, bytes: uploaded.bytes, sourceKeys: [...references.get(url)],
      };
      imageMappings.push(mapping);
      onImageMapped(mapping);
    } catch (error) {
      status = 'failed';
      const { value: targetUrl } = rewriteDaUrls(url, scope);
      const action = targetUrl === url ? 'kept-original-url' : 'rewritten-to-source-api';
      const failure = {
        url, error: error.message, sourceKeys: [...references.get(url)], action,
        ...(targetUrl !== url && { targetUrl }),
      };
      imageErrors.push(failure);
      onImageError(failure);
      onProgress({ phase: `Image upload failed; ${action}`, key: url, status: action, error: error.message });
    }
    completed += 1;
    progress(url, status, mapping && { mediaUrl: mapping.mediaUrl, relativeUrl: mapping.relativeUrl });
  }, IMAGE_CONCURRENCY);
  return { replacements, imageErrors, urls, uploadedImageUrls, reusedImageUrls, imageMappings };
}

/**
 * Applies successful image uploads, then DA URL rewrites, retaining original-body provenance.
 * @param {object} object Planned source object.
 * @param {Map<string,string>} replacements Successful image URL replacements.
 * @param {object} scope Migration scope.
 * @param {string[]} externalPrefixes Site `externalImageUrlPrefixes`, kept unchanged.
 * @returns {object} Prepared body, byte length, source hash and applied URL rewrites.
 */
function prepareObject(object, replacements, scope, externalPrefixes, transformObject = (prepared) => prepared) {
  const imageBody = object.contentType === 'text/html'
    ? Buffer.from(rewriteImageUrls(object.body.toString('utf8'), replacements, scope.org, scope.hlx6Site, externalPrefixes))
    : object.body;
  const { body, rewrites } = rewriteDaBody({ ...object, body: imageBody }, scope);
  return transformObject({
    ...object,
    body,
    urlRewrites: rewrites.map((item) => ({ key: object.sourceKey || object.key, ...item })),
    metadata: {
      ...object.metadata,
      'uncompressed-length': String(body.length),
      'da-source-sha256': sha256(object.body),
    },
  });
}

function writeRank(kind) {
  return ({ version: 0, audit: 1, doc: 2, sheet: 2, media: 2, trash: 2, folder: 3 })[kind] ?? 4;
}

/**
 * Executes or plans the sample migration. Overwrites or kept target objects require explicit opt-in; no deletes.
 */
export async function runMigration(plan, {
  client,
  scope,
  execute = false,
  overwrite = false,
  keepExisting = false,
  mediaToken,
  daSourceToken,
  fetchImpl,
  onProgress = () => {},
  onImageError = () => {},
  onImageUploaded = () => {},
  onImageReused = () => {},
  onImageMapped = () => {},
  externalImageUrlPrefixes = [],
  transformObject,
}) {
  let ignoredTargetObjects = [];
  const statuses = await inspectDestination(client, scope, plan.objects, {
    overwrite, keepExisting, requireEmpty: execute, onProgress,
    onIgnored: (keys) => { ignoredTargetObjects = keys; },
  });
  const active = activeObjects(plan.objects, statuses);
  const keptObjects = plan.objects.length - active.length;
  if (keptObjects) {
    onProgress({ phase: 'Keeping existing target objects', completed: keptObjects, total: plan.objects.length });
  }
  const externalPrefixImageUrls = collectExternalPrefixImageUrls(active, externalImageUrlPrefixes);
  if (externalPrefixImageUrls.length) {
    onProgress({
      phase: 'Keeping images matching externalImageUrlPrefixes', count: externalPrefixImageUrls.length,
      urls: externalPrefixImageUrls.map(({ url }) => url),
    });
  }
  if (!execute) {
    const imageUrls = [...collectImageReferences(active, scope, onProgress, externalImageUrlPrefixes).keys()];
    onProgress({ phase: 'Collecting image upload candidates (dry run; no uploads)' });
    const activeSourceKeys = new Set(active.map((object) => object.sourceKey || object.key));
    return {
      dryRun: true,
      statuses,
      imageUrls,
      externalPrefixImageUrls,
      imageErrors: [],
      uploadedImageUrls: [],
      reusedImageUrls: [],
      imageMappings: [],
      objects: active.length,
      keptObjects,
      ignoredTargetObjects,
      urlRewrites: plan.urlRewrites
        ? plan.urlRewrites.filter(({ key }) => activeSourceKeys.has(key))
        : active.flatMap((object) => (
          rewriteDaBody(object, scope).rewrites.map((item) => ({ key: object.sourceKey || object.key, ...item }))
        )),
    };
  }

  const {
    replacements, imageErrors, urls, uploadedImageUrls, reusedImageUrls, imageMappings,
  } = await prepareImages(active, {
    client, scope, mediaToken, daSourceToken, fetchImpl, onProgress, onImageError, onImageUploaded, onImageReused, onImageMapped,
    externalPrefixes: externalImageUrlPrefixes,
  });
  onProgress({ phase: 'Preparing target objects', completed: 0, total: active.length });
  const objects = active.map((object, index) => {
    const prepared = prepareObject(object, replacements, scope, externalImageUrlPrefixes, transformObject);
    onProgress({
      phase: 'Preparing target objects', completed: index + 1, total: active.length,
      key: object.key, sourceKey: object.sourceKey, kind: object.kind, status: 'prepared', bytes: prepared.body.length,
    });
    return prepared;
  });
  const ranks = [...new Set(objects.map((object) => writeRank(object.kind)))].sort((a, b) => a - b);
  const results = [];
  let completed = 0;
  const total = objects.filter((object) => statuses.get(object.key) !== 'exists').length;
  const written = (object, status) => {
    completed += 1;
    onProgress({ phase: 'Writing target objects', completed, total, key: object.key, sourceKey: object.sourceKey, status, kind: object.kind });
  };
  onProgress({ phase: 'Writing target objects', completed, total });
  for (const rank of ranks) {
    const stage = objects.filter((object) => writeRank(object.kind) === rank
      && statuses.get(object.key) !== 'exists');
    const stageResults = await processQueue(stage, async (object) => {
      const input = {
        Bucket: SOURCE_BUCKET,
        Key: object.key,
        Body: object.contentEncoding === 'gzip' ? gzipSync(object.body) : object.body,
        ContentType: object.contentType,
        Metadata: object.metadata,
        ...(!overwrite && { IfNoneMatch: '*' }),
        ...(object.contentEncoding && { ContentEncoding: object.contentEncoding }),
      };
      try {
        await putObject(client, scope, input);
        written(object, 'written');
        return { key: object.key, status: 'written', kind: object.kind };
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 412) {
          const head = await headObject(client, SOURCE_BUCKET, object.key);
          if (belongsToMigration(head, plan.objects.find(({ key }) => key === object.key))) {
            written(object, 'exists');
            return { key: object.key, status: 'exists', kind: object.kind };
          }
        }
        throw error;
      }
    }, WRITE_CONCURRENCY);
    results.push(...stageResults);
  }
  return {
    dryRun: false,
    statuses,
    imageUrls: urls,
    uploadedImageUrls,
    reusedImageUrls,
    imageMappings,
    imageErrors,
    externalPrefixImageUrls,
    urlRewrites: objects.flatMap((object) => object.urlRewrites),
    objects: active.length,
    keptObjects,
    ignoredTargetObjects,
    results,
  };
}