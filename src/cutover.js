/**
 * Automated cutover of a migrated site: pin the content bus and switch the content
 * source to the source bus in the site config, then flip the DA_SITE_BACKENDS KV
 * entry so DA serves the site from HLX6.
 */

// Production DA_SITE_BACKENDS namespace shared by da-admin and da-content.
export const SITE_BACKENDS = Object.freeze({
  accountId: '852dfa4ae1b0d579df29be65b986c101',
  namespaceId: '90c6a793da054676b11134d647f0aeaf',
});
const CONTENT_BUS_ID = /^[0-9a-f]{32,64}$/;

/**
 * Resolves the content bus a site config currently serves, including legacy string pins.
 * @param {object} content Site config `content`.
 * @returns {string|undefined} Content bus ID.
 */
export function effectiveContentBusId(content) {
  return typeof content?.fixedContentBusId === 'string' && content.fixedContentBusId
    ? content.fixedContentBusId : content?.contentBusId;
}

async function cloudflareError(response) {
  const text = await response.text().catch(() => '');
  let detail = text.slice(0, 200);
  try {
    const errors = JSON.parse(text).errors || [];
    if (errors.length) detail = errors.map(({ code, message }) => `${code}: ${message}`).join('; ');
  } catch {
    // keep raw text
  }
  return detail;
}

/**
 * Minimal Cloudflare REST client for the DA_SITE_BACKENDS namespace.
 * @param {object} options
 * @param {string} options.token Cloudflare API token with Workers KV Storage edit permission.
 * @param {Function} [options.fetchImpl]
 */
export function createSiteBackends({ token, fetchImpl = fetch, ...ids } = {}) {
  if (!token) {
    throw new Error('CLOUDFLARE_API_TOKEN is required to update DA_SITE_BACKENDS (Workers KV Storage: Edit on the DA account)');
  }
  const { accountId, namespaceId } = { ...SITE_BACKENDS, ...ids };
  const url = (key) => `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(key)}`;
  const headers = { authorization: `Bearer ${token}` };
  return {
    async get(key) {
      const response = await fetchImpl(url(key), { headers });
      if (response.status === 404) {
        await response.body?.cancel?.();
        return null;
      }
      if (!response.ok) {
        throw new Error(`DA_SITE_BACKENDS read failed (${response.status}) for ${key}: ${await cloudflareError(response)}`);
      }
      return response.text();
    },
    async put(key, value) {
      const response = await fetchImpl(url(key), {
        method: 'PUT', headers: { ...headers, 'content-type': 'text/plain' }, body: value,
      });
      if (!response.ok) {
        throw new Error(`DA_SITE_BACKENDS write failed (${response.status}) for ${key}: ${await cloudflareError(response)}`);
      }
      await response.body?.cancel?.();
    },
  };
}

/**
 * Lowercased DA_SITE_BACKENDS key for a site.
 * @param {string} org
 * @param {string} site
 */
export function siteBackendKey(org, site) {
  return `${org}/${site}`.toLowerCase();
}

/**
 * Sets the site's DA_SITE_BACKENDS entry to hlx6 (without expiration) and waits until reads
 * return it; KV is eventually consistent, so reads can be stale for up to about 60 seconds.
 */
export async function setSiteBackend({
  kv, key, attempts = 24, delayMs = 5000, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
}) {
  await kv.put(key, 'hlx6');
  let value;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
     
    value = await kv.get(key);
    if (value?.trim().toLowerCase() === 'hlx6') return { key, value: 'hlx6' };
     
    if (attempt < attempts) await sleep(delayMs);
  }
  throw new Error(`DA_SITE_BACKENDS ${key} still reads "${value}" ${Math.round((attempts - 1) * delayMs / 1000)}s after writing "hlx6"`);
}

function configUrls(org, site) {
  const base = `https://api.aem.live/${org}/sites/${site}`;
  return { config: `${base}/config.json`, content: `${base}/config/content.json` };
}

async function readContent({ org, site, token, fetchImpl }) {
  const { config: url } = configUrls(org, site);
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`Target config fetch failed (${response.status}): ${url}`);
  const config = await response.json();
  if (!config?.content || typeof config.content !== 'object') {
    throw new Error(`Target config has no content section: ${url}`);
  }
  return config.content;
}

async function writeContent({ org, site, token, fetchImpl }, content) {
  const { content: url } = configUrls(org, site);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(content),
  });
  if (!response.ok) {
    const reason = response.headers?.get?.('x-error') || await response.text().catch(() => '');
    const hint = response.status === 403 ? ' (changing fixedContentBusId or the source of a site with cdn.prod.host requires the config:ops permission)' : '';
    throw new Error(`Target config content update failed (${response.status})${reason ? `: ${reason}` : ''}${hint}: ${url}`);
  }
  await response.body?.cancel?.();
}

function assertExpectedBus(content, expectedContentBusId, url) {
  const current = effectiveContentBusId(content);
  if (!CONTENT_BUS_ID.test(current || '')) throw new Error(`Target config has no valid contentBusId: ${url}`);
  if (current !== expectedContentBusId) {
    throw new Error(`Target contentBusId ${current} differs from the migration scope ${expectedContentBusId}; refusing automatic cutover: ${url}`);
  }
  return current;
}

/**
 * Switches the target content source to the source bus in one config update that also pins
 * the current content bus (`fixedContentBusId: true`); without the pin, the config service
 * derives a new contentBusId from the source URL and existing preview/publish content is lost.
 * @param {object} options
 * @param {string} options.expectedContentBusId Content bus used by the migration scope.
 * @returns {Promise<{status: 'exists'|'written', url: string, contentBusId: string}>}
 */
/**
 * Image prefixes HLX6 keeps unchanged after the cutover: the ones already configured on the
 * site's `content.source` plus the requested ones (e.g. DAM hosts decided during the migration).
 */
function keptImagePrefixes(content, requested = []) {
  const current = content.source?.externalImageUrlPrefixes;
  return [...new Set([...(Array.isArray(current) ? current : [current]), ...requested]
    .filter((prefix) => typeof prefix === 'string' && prefix))];
}

function hasPrefixes(content, prefixes) {
  const current = keptImagePrefixes(content);
  return prefixes.every((prefix) => current.includes(prefix));
}

export async function switchToSourceBus({
  org, site, token, expectedContentBusId, externalImageUrlPrefixes = [], fetchImpl = fetch,
}) {
  const options = { org, site, token, fetchImpl };
  const { config: url } = configUrls(org, site);
  const content = await readContent(options);
  const contentBusId = assertExpectedBus(content, expectedContentBusId, url);
  const prefixes = keptImagePrefixes(content, externalImageUrlPrefixes);
  if (content.fixedContentBusId === true && content.contentBusId === contentBusId
    && content.source?.type === 'sourcebus' && hasPrefixes(content, prefixes)) {
    return { status: 'exists', url, contentBusId, externalImageUrlPrefixes: prefixes };
  }
  // The new source keeps the image prefixes, which HLX6 honors on saves and previews.
  await writeContent(options, {
    ...content, contentBusId, fixedContentBusId: true,
    source: { type: 'sourcebus', ...(prefixes.length && { externalImageUrlPrefixes: prefixes }) },
  });
  const updated = await readContent(options);
  if (updated.fixedContentBusId !== true || updated.contentBusId !== contentBusId) {
    throw new Error(`CRITICAL: target content bus is no longer pinned to ${contentBusId} (now ${updated.contentBusId}, fixedContentBusId=${updated.fixedContentBusId}); restore it immediately: ${url}`);
  }
  if (updated.source?.type !== 'sourcebus') {
    throw new Error(`Target content source is "${updated.source?.type}" after switching to sourcebus: ${url}`);
  }
  if (!hasPrefixes(updated, prefixes)) {
    throw new Error(`Target content source lacks externalImageUrlPrefixes ${JSON.stringify(prefixes)} after switching to sourcebus; editor saves would copy those images to the media bus: ${url}`);
  }
  return { status: 'written', url, contentBusId, externalImageUrlPrefixes: prefixes };
}

/**
 * Cuts a migrated site over to HLX6: config first, then DA_SITE_BACKENDS, so DA never routes
 * to HLX6 while the config still points elsewhere. Idempotent: safe to re-run after a failure.
 * Without `execute`, only reads the config and KV entry and reports the planned changes.
 * @param {object} options
 * @param {object} options.state Mutable report object updated as each step completes.
 * @returns {Promise<object>} The updated state.
 */
export async function runCutover({
  org, site, token, kv, expectedContentBusId, externalImageUrlPrefixes = [], execute = false, fetchImpl = fetch,
  run = (label, operation) => operation(), log = () => {}, state = {},
}) {
  const key = siteBackendKey(org, site);
  state.status = 'failed';
  if (execute) {
    state.config = await run('Cutover: pinning content bus and switching source to sourcebus', () => switchToSourceBus({
      org, site, token, expectedContentBusId, externalImageUrlPrefixes, fetchImpl,
    }));
  } else {
    const { config: url } = configUrls(org, site);
    const content = await run('Cutover: reading target config', () => readContent({ org, site, token, fetchImpl }));
    const contentBusId = assertExpectedBus(content, expectedContentBusId ?? effectiveContentBusId(content), url);
    const prefixes = keptImagePrefixes(content, externalImageUrlPrefixes);
    const done = content.fixedContentBusId === true && content.contentBusId === contentBusId
      && content.source?.type === 'sourcebus' && hasPrefixes(content, prefixes);
    state.config = {
      status: done ? 'exists' : 'planned', url, contentBusId, source: content.source?.type, externalImageUrlPrefixes: prefixes,
    };
  }
  log(`Cutover config: ${state.config.status}; fixedContentBusId=true; contentBusId=${state.config.contentBusId}; source=sourcebus; externalImageUrlPrefixes=${JSON.stringify(state.config.externalImageUrlPrefixes || [])}`);
  state.siteBackend = { key, previous: await run(`Cutover: reading DA_SITE_BACKENDS ${key}`, () => kv.get(key)) };
  if (execute && state.siteBackend.previous?.trim().toLowerCase() !== 'hlx6') {
    await run(`Cutover: setting DA_SITE_BACKENDS ${key} to hlx6`, () => setSiteBackend({ kv, key }));
  }
  if (execute) state.siteBackend.value = 'hlx6';
  log(`Cutover DA_SITE_BACKENDS: ${key} ${state.siteBackend.previous ?? '(missing)'} -> hlx6${execute ? '' : ' (planned)'}`);
  state.status = execute ? 'completed' : 'planned';
  return state;
}
