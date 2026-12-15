import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createSiteBackends, runCutover } from '../src/cutover.js';

const BUS = 'b'.repeat(59);
const CONFIG = 'https://api.aem.live/acme/sites/web/config.json';
const CONTENT = 'https://api.aem.live/acme/sites/web/config/content.json';
const KV = 'https://api.cloudflare.com/client/v4/accounts/852dfa4ae1b0d579df29be65b986c101/storage/kv/namespaces/90c6a793da054676b11134d647f0aeaf/values/acme%2Fweb';

function fakeApis({ content, kvValue = 'da', configPost = (body) => body }) {
  const calls = [];
  const state = { content: structuredClone(content), kv: kvValue };
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ url, method, body: options.body, auth: options.headers?.authorization });
    if (url === CONFIG && method === 'GET') return Response.json({ content: state.content });
    if (url === CONTENT && method === 'POST') {
      const result = configPost(JSON.parse(options.body));
      if (result instanceof Response) return result;
      state.content = result;
      return Response.json(result);
    }
    if (url === KV && method === 'GET') return state.kv === null ? new Response('', { status: 404 }) : new Response(state.kv);
    if (url === KV && method === 'PUT') {
      state.kv = options.body;
      return Response.json({ success: true });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };
  const kv = createSiteBackends({ token: 'cf-token', fetchImpl });
  return { calls, state, fetchImpl, kv };
}

const cutover = (apis, options = {}) => runCutover({
  org: 'acme', site: 'web', token: 'da-token', kv: apis.kv, fetchImpl: apis.fetchImpl,
  expectedContentBusId: BUS, execute: true, ...options,
});

it('pins the content bus and switches to sourcebus in one config update before setting the KV backend', async () => {
  const apis = fakeApis({ content: {
    contentBusId: BUS, source: { type: 'markup', url: 'https://content.da.live/acme/web/' },
    overlay: { type: 'markup', url: 'https://overlay.example' },
  } });
  const state = await cutover(apis);
  assert.deepEqual(apis.calls.filter(({ method }) => method !== 'GET').map(({ url, method }) => `${method} ${url}`), [
    `POST ${CONTENT}`, `PUT ${KV}`,
  ]);
  assert.deepEqual(JSON.parse(apis.calls.find(({ method }) => method === 'POST').body), {
    contentBusId: BUS, fixedContentBusId: true, source: { type: 'sourcebus' },
    overlay: { type: 'markup', url: 'https://overlay.example' },
  });
  assert.equal(apis.state.kv, 'hlx6');
  assert.equal(apis.calls.find(({ url }) => url === CONTENT).auth, 'Bearer da-token');
  assert.equal(apis.calls.find(({ url }) => url === KV).auth, 'Bearer cf-token');
  assert.deepEqual(state, {
    status: 'completed',
    config: { status: 'written', url: CONFIG, contentBusId: BUS, externalImageUrlPrefixes: [] },
    siteBackend: { key: 'acme/web', previous: 'da', value: 'hlx6' },
  });
});

it('keeps existing image prefixes and adds decided ones when switching to sourcebus', async () => {
  const apis = fakeApis({ content: {
    contentBusId: BUS, source: { type: 'markup', url: 'https://content.da.live/acme/web/', externalImageUrlPrefixes: ['https://a.example/dam/'] },
  } });
  const state = await cutover(apis, { externalImageUrlPrefixes: ['https://b.example/content/dam/', 'https://a.example/dam/'] });
  assert.deepEqual(apis.state.content.source, {
    type: 'sourcebus', externalImageUrlPrefixes: ['https://a.example/dam/', 'https://b.example/content/dam/'],
  });
  assert.deepEqual(state.config.externalImageUrlPrefixes, ['https://a.example/dam/', 'https://b.example/content/dam/']);
  // Already cut over: a new prefix is still added; nothing changes when all are present.
  await cutover(apis, { externalImageUrlPrefixes: ['https://c.example/dam/'] });
  assert.deepEqual(apis.state.content.source.externalImageUrlPrefixes,
    ['https://a.example/dam/', 'https://b.example/content/dam/', 'https://c.example/dam/']);
  const posts = apis.calls.filter(({ method }) => method === 'POST').length;
  assert.equal((await cutover(apis, { externalImageUrlPrefixes: ['https://c.example/dam/'] })).config.status, 'exists');
  assert.equal(apis.calls.filter(({ method }) => method === 'POST').length, posts);
});

it('fails the cutover when the config service drops the image prefixes', async () => {
  const apis = fakeApis({
    content: { contentBusId: BUS, source: { type: 'markup' } },
    configPost: (body) => ({ ...body, source: { type: 'sourcebus' } }),
  });
  await assert.rejects(cutover(apis, { externalImageUrlPrefixes: ['https://a.example/dam/'] }), /lacks externalImageUrlPrefixes/);
  assert.equal(apis.state.kv, 'da');
});

it('replaces a legacy string pin with the boolean flag on the same content bus', async () => {
  const apis = fakeApis({ content: { contentBusId: 'c'.repeat(59), fixedContentBusId: BUS, source: { type: 'markup' } } });
  await cutover(apis);
  assert.equal(apis.state.content.contentBusId, BUS);
  assert.equal(apis.state.content.fixedContentBusId, true);
});

it('refuses to cut over a target serving a different content bus than the migration', async () => {
  const apis = fakeApis({ content: { contentBusId: 'c'.repeat(59), source: { type: 'markup' } } });
  await assert.rejects(cutover(apis), /differs from the migration scope/);
  assert.ok(apis.calls.every(({ method }) => method === 'GET'));
});

it('stops before the KV update when the config update is denied, and re-runs idempotently once fixed', async () => {
  let denied = true;
  const apis = fakeApis({
    content: { contentBusId: BUS, source: { type: 'markup' } },
    configPost: (body) => (denied ? new Response('', { status: 403, headers: { 'x-error': 'not allowed to modify fixedContentBusId' } }) : body),
  });
  const state = {};
  await assert.rejects(cutover(apis, { state }), /403.*not allowed to modify fixedContentBusId.*config:ops/);
  assert.equal(state.status, 'failed');
  assert.equal(apis.state.kv, 'da');
  denied = false;
  await cutover(apis, { state });
  assert.equal(state.status, 'completed');
  apis.calls.length = 0;
  await cutover(apis);
  assert.ok(apis.calls.every(({ method }) => method === 'GET'), 'a completed cutover is not rewritten');
});

it('fails loudly when the service changes the content bus after the update', async () => {
  const apis = fakeApis({
    content: { contentBusId: BUS, source: { type: 'markup' } },
    configPost: (body) => ({ ...body, contentBusId: 'e'.repeat(59) }),
  });
  await assert.rejects(cutover(apis), /CRITICAL: target content bus is no longer pinned/);
  assert.equal(apis.state.kv, 'da');
});

it('only reads config and KV in dry-run, defaulting to the configured content bus', async () => {
  const apis = fakeApis({ content: { contentBusId: BUS, source: { type: 'markup' } }, kvValue: null });
  const state = await cutover(apis, { execute: false, expectedContentBusId: undefined });
  assert.ok(apis.calls.every(({ method }) => method === 'GET'));
  assert.equal(state.status, 'planned');
  assert.equal(state.config.status, 'planned');
  assert.deepEqual(state.siteBackend, { key: 'acme/web', previous: null });
});

it('requires a Cloudflare API token', () => {
  assert.throws(() => createSiteBackends({}), /CLOUDFLARE_API_TOKEN is required/);
});

it('waits for eventually consistent KV reads after writing hlx6', async () => {
  const { setSiteBackend } = await import('../src/cutover.js');
  const reads = ['da', 'da', 'hlx6'];
  const sleeps = [];
  const kv = { put: async () => {}, get: async () => reads.shift() };
  assert.deepEqual(await setSiteBackend({ kv, key: 'acme/web', delayMs: 7, sleep: async (ms) => sleeps.push(ms) }), { key: 'acme/web', value: 'hlx6' });
  assert.deepEqual(sleeps, [7, 7]);
  await assert.rejects(
    setSiteBackend({ kv: { put: async () => {}, get: async () => 'da' }, key: 'acme/web', attempts: 3, sleep: async () => {} }),
    /still reads "da" 10s after writing "hlx6"/,
  );
});
