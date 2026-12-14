/*
 * Structured Content (SC) conversion: DA stores SC schemas and documents as HTML, HLX6 as JSON.
 * Only loaded (dynamic import) when hasStructuredContent() finds SC content in the plan, so sites
 * without SC never load this module or the SC SDK.
 */
import { convertSchema } from 'migrate-sc-to-helix6/convert-schema';
import { convertDocument, isScDocument } from 'migrate-sc-to-helix6/convert-document';
import { collectExternalImageUrls } from './migration.js';

export const SCHEMA_PATH = /^\/\.da\/forms\/schemas\/[^/]+\.html$/;
const MEDIA_BUS_PATH = /^(?:\.\/)?media_[0-9a-f]+\.[a-z0-9]+$/i;
const toJsonPath = (path) => path.replace(/\.html$/i, '.json');
const errorMessage = (error) => error?.message || String(error);

function sitePath(object, scope) {
  const prefix = `${scope.org}/${scope.hlx6Site}`;
  return object.key.startsWith(`${prefix}/`) ? object.key.slice(prefix.length) : undefined;
}

function schemaNameOf(path) {
  return path.split('/').at(-1).replace(/\.html$/i, '');
}

function describeSchemaIssues(issues) {
  return issues.map((issue) => `${issue.schemaPath}: ${issue.message}`);
}

function convertAuditPaths(body) {
  const lines = body.toString('utf8').split('\n').map((line) => {
    if (!line) return line;
    const activity = JSON.parse(line);
    if (typeof activity.p !== 'string' || !/\.html$/i.test(activity.p)) return line;
    return JSON.stringify({ ...activity, p: toJsonPath(activity.p) });
  });
  return Buffer.from(lines.join('\n'), 'utf8');
}

/**
 * Converts SC schemas and documents in a migration plan to HLX6 JSON targets.
 * Plan bodies stay the original HTML (ownership hashes); only keys, the `sc` marker,
 * trash/version path metadata and generated audit paths change. Conversion runs again at
 * transfer time on the rewritten body, see transformObject().
 * @param {object} plan Plan from buildMigrationPlan(); mutated.
 * @param {{org:string, hlx6Site:string}} scope Migration scope.
 * @returns {{summary: object, warnings: object[], failures: object[], transformObject: Function,
 *   documentFolders: string[]}} Conversion report and the transfer-time transform.
 */
export function applyStructuredContent(plan, scope) {
  const failures = [];
  const bestEffortFailures = [];
  const validationErrors = [];
  const missingSchemas = [];
  const schemaIssues = [];
  const nonMediaImages = [];
  const schemas = new Map();
  const convertedPaths = new Set();
  const convertedDaIds = new Set();
  const documentFolders = new Set();
  const counts = { schemas: 0, documents: 0, trash: 0, versions: 0 };
  const htmlObjects = plan.objects.filter((object) => object.contentType === 'text/html');
  const plannedKeys = new Set(plan.objects.map((object) => object.key));
  const mark = (object, sc, path) => {
    const key = toJsonPath(object.key);
    if (key !== object.key && plannedKeys.has(key)) {
      throw new Error(`Converted target ${key} collides with another source object`);
    }
    plannedKeys.add(key);
    Object.assign(object, { key, sc });
    if (path) convertedPaths.add(path);
    if (object.kind !== 'version' && object.daId) convertedDaIds.add(object.daId);
    if (object.metadata['doc-path']) object.metadata['doc-path'] = toJsonPath(object.metadata['doc-path']);
    if (object.metadata['doc-path-hint']) object.metadata['doc-path-hint'] = toJsonPath(object.metadata['doc-path-hint']);
  };
  const fail = (object, error, bestEffort) => {
    const item = { key: object.sourceKey, kind: object.kind, error: errorMessage(error) };
    if (bestEffort) bestEffortFailures.push({ ...item, action: 'kept-html' });
    else failures.push(item);
  };

  // Schemas first: documents are validated against them (rule S1-S6).
  for (const object of htmlObjects) {
    const path = sitePath(object, scope);
    if (object.kind !== 'doc' || !path || !SCHEMA_PATH.test(path)) continue;
    try {
      const { schema, errors, warnings } = convertSchema(object.body.toString('utf8'));
      schemas.set(schemaNameOf(path), schema);
      if (errors.length || warnings.length) {
        schemaIssues.push({
          key: object.sourceKey, errors: describeSchemaIssues(errors), warnings: describeSchemaIssues(warnings),
        });
      }
      mark(object, { type: 'schema' }, path);
      counts.schemas += 1;
    } catch (error) {
      fail(object, error, false);
    }
  }

  for (const object of htmlObjects) {
    if (object.sc) continue;
    const path = sitePath(object, scope);
    const isVersion = object.kind === 'version';
    const hint = object.metadata['doc-path-hint'];
    if (isVersion && hint && SCHEMA_PATH.test(hint)) {
      try {
        convertSchema(object.body.toString('utf8'));
        mark(object, { type: 'schema' });
        counts.versions += 1;
      } catch (error) {
        fail(object, error, true);
      }
      continue;
    }
    if (path?.startsWith('/.da/')) continue;
    const html = object.body.toString('utf8');
    if (!isScDocument(html)) continue;
    const bestEffort = object.kind !== 'doc';
    try {
      const { schemaName, images } = convertDocument(html);
      if (object.kind === 'doc') {
        const schema = schemas.get(schemaName);
        if (!schema) missingSchemas.push({ key: object.sourceKey, schemaName });
        else {
          const { errors } = convertDocument(html, schema);
          if (errors.length) validationErrors.push({ key: object.sourceKey, schemaName, errors });
        }
        const handled = new Set(collectExternalImageUrls(html, scope.org, scope.hlx6Site, []));
        const retained = images.filter((url) => !MEDIA_BUS_PATH.test(url) && !handled.has(url));
        if (retained.length) nonMediaImages.push({ key: object.sourceKey, urls: retained });
        documentFolders.add(path.slice(0, path.lastIndexOf('/') + 1));
      }
      mark(object, { type: 'document' }, isVersion ? undefined : path);
      counts[{ doc: 'documents', trash: 'trash', version: 'versions' }[object.kind] || 'documents'] += 1;
    } catch (error) {
      fail(object, error, bestEffort);
    }
  }

  // Generated audit activities point to the document paths (current, trashed or earlier), now .json.
  for (const object of plan.objects) {
    if (object.kind === 'audit' && convertedDaIds.has(object.daId)) {
      object.body = convertAuditPaths(object.body);
      object.metadata['uncompressed-length'] = String(object.body.length);
    }
  }

  const api = `https://api.aem.live/${scope.org}/sites/${scope.hlx6Site}/source`;
  const sourceUrl = (path) => `${api}${path}`;
  const urlTargets = new Map([...convertedPaths].map((path) => [sourceUrl(path), sourceUrl(toJsonPath(path))]));
  const convertTargetUrl = (url) => {
    const [base, suffix = ''] = url.split(/(?=[?#])/);
    return urlTargets.has(base) ? `${urlTargets.get(base)}${suffix}` : url;
  };
  plan.urlRewrites?.forEach((rewrite) => { rewrite.targetUrl = convertTargetUrl(rewrite.targetUrl); });

  /**
   * Transfer-time transform, applied after image and DA URL rewrites. Converts marked objects and
   * points rewritten same-site source URLs of converted documents to their .json path.
   * @param {object} object Prepared object (rewritten body, original-body hash metadata).
   * @returns {object} Object to write.
   */
  function transformObject(object) {
    let { body } = object;
    let { urlRewrites } = object;
    if (urlTargets.size && urlRewrites?.length) {
      let text = body.toString('utf8');
      urlRewrites = urlRewrites.map((rewrite) => {
        const targetUrl = convertTargetUrl(rewrite.targetUrl);
        if (targetUrl !== rewrite.targetUrl) text = text.split(rewrite.targetUrl).join(targetUrl);
        return { ...rewrite, targetUrl };
      });
      body = Buffer.from(text, 'utf8');
    }
    if (!object.sc) return { ...object, body, urlRewrites };
    const html = body.toString('utf8');
    const { text } = object.sc.type === 'schema' ? convertSchema(html) : convertDocument(html);
    const json = Buffer.from(text, 'utf8');
    return {
      ...object,
      body: json,
      urlRewrites,
      contentType: 'application/json',
      metadata: { ...object.metadata, 'uncompressed-length': String(json.length) },
    };
  }

  const warnings = [
    [validationErrors, 'sc-validation-errors', 'Structured content documents were converted but fail validation against their schema; authors can correct them in the editor'],
    [missingSchemas, 'sc-schema-not-found', 'Structured content documents reference a schema that is not in /.da/forms/schemas/; they were converted without validation'],
    [schemaIssues, 'sc-schema-issues', 'Structured content schemas were converted with SC SDK schema issues'],
    [nonMediaImages, 'sc-non-media-bus-images', 'Structured content documents keep image URLs that are not media bus paths; HLX6 publishing does not copy or optimize them'],
    [bestEffortFailures, 'sc-conversion-skipped', 'Structured content trash or version snapshots could not be converted and were kept as HTML'],
  ].filter(([items]) => items.length).map(([items, id, description]) => ({
    id, severity: 'warning', description, count: items.length, items,
  }));
  return {
    summary: { ...counts, failed: failures.length, failures },
    warnings,
    failures,
    transformObject,
    documentFolders: [...documentFolders].sort(),
  };
}

function firstSheetName(rows) {
  return Object.hasOwn(rows, 'data') ? 'data' : Object.keys(rows)[0];
}

function isFormEditor(editor) {
  try {
    return new URL(editor, 'https://da.live').pathname === '/form';
  } catch {
    return false;
  }
}

/**
 * Builds the project-config transform for SC sites. HLX6 DA reads `editor.path` rules only from
 * the site config, so org-level rules covering the source site are copied into the site rules,
 * and rule prefixes move from the source org/site to the target org/site.
 * @param {object} options Scope, SC document folders, DA token and fetch.
 * @returns {Function} async (sheetRows) => { rows, warnings, editorPaths }.
 */
export function editorPathTransform({ scope, documentFolders, daConfigToken, fetchImpl = fetch }) {
  const sourceRoot = `/${scope.daOrg || scope.org}/${scope.daSite}`.toLowerCase();
  const targetRoot = `/${scope.org}/${scope.hlx6Site}`;
  const covers = (prefix) => {
    const lower = prefix.toLowerCase();
    return `${sourceRoot}/`.startsWith(lower) || lower.startsWith(`${sourceRoot}/`) || lower === sourceRoot;
  };
  const retarget = (value) => {
    const [prefix, ...rest] = value.split('=');
    const lower = prefix.toLowerCase();
    const path = lower.startsWith(sourceRoot) ? prefix.slice(sourceRoot.length) : '/';
    return [`${targetRoot}${path}`, ...rest].join('=');
  };
  return async (sourceRows) => {
    const rows = { ...sourceRows };
    const sheet = firstSheetName(rows) || 'data';
    const siteRows = [...(rows[sheet] || [])];
    const editorPaths = { retargeted: [], fromOrg: [] };
    siteRows.forEach((row, index) => {
      if (row?.key !== 'editor.path' || typeof row.value !== 'string' || !covers(row.value.split('=')[0])) return;
      const value = retarget(row.value);
      if (value !== row.value) {
        siteRows[index] = { ...row, value };
        editorPaths.retargeted.push({ from: row.value, to: value });
      }
    });
    const orgUrl = `https://admin.da.live/config/${scope.daOrg || scope.org}`;
    const response = await fetchImpl(orgUrl, {
      headers: daConfigToken ? { authorization: `Bearer ${daConfigToken}` } : {},
    });
    if (response.ok) {
      const orgConfig = await response.json();
      const orgSheet = orgConfig?.[firstSheetName(orgConfig || {})];
      const orgRows = (Array.isArray(orgSheet) ? orgSheet : orgSheet?.data) || [];
      const sitePrefixes = new Set(siteRows.filter((row) => row?.key === 'editor.path')
        .map((row) => String(row.value).split('=')[0].toLowerCase()));
      orgRows.filter((row) => row?.key === 'editor.path' && typeof row.value === 'string'
        && covers(row.value.split('=')[0])).forEach((row) => {
        const value = retarget(row.value);
        if (sitePrefixes.has(value.split('=')[0].toLowerCase())) return;
        sitePrefixes.add(value.split('=')[0].toLowerCase());
        siteRows.push({ ...Object.fromEntries(Object.keys(siteRows[0] || row).map((key) => [key, ''])), key: 'editor.path', value });
        editorPaths.fromOrg.push({ from: row.value, to: value });
      });
    } else if (response.status !== 404) {
      throw new Error(`DA org config fetch failed (${response.status}): ${orgUrl}`);
    }
    if (siteRows.length) rows[sheet] = siteRows;
    const rules = siteRows.filter((row) => row?.key === 'editor.path' && typeof row.value === 'string')
      .map((row) => row.value.split('='));
    const uncovered = documentFolders.filter((folder) => {
      const path = `${targetRoot}${folder}`.toLowerCase();
      const match = rules.filter(([prefix]) => path.startsWith(prefix.toLowerCase()))
        .sort((a, b) => b[0].length - a[0].length)[0];
      return !match || !isFormEditor(match.slice(1).join('='));
    });
    const warnings = uncovered.length ? [{
      id: 'sc-editor-path-missing', severity: 'warning',
      description: 'Structured content folders have no editor.path rule for the form editor in the site config; HLX6 DA opens their .json documents in the sheet editor',
      count: uncovered.length, items: uncovered,
    }] : [];
    return { rows, warnings, editorPaths };
  };
}
