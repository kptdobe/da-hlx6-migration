import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { exportWayBack } from '../src/way-back.js';
import { paceReads, paceTransport } from '../src/way-back-storage.js';

const SOURCE = 'sample/source';
const TARGET = 'sample/target';
const PREFIX = `${SOURCE}/`;
const OLD = new Date('2026-08-11T11:59:55Z');
const SINCE = '2026-08-11T12:00:00Z';
const NOW = new Date('2026-08-11T12:01:00Z');
const row = (file, at, meta = {}) => ({ Key: `${SOURCE}${file}`, Size: 8, ETag: `"${file}"`, LastModified: at, meta });

async function directory(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'test-way-back-storage-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  return path.join(temp, 'export');
}

function storage(pages, { fail, changed, missingToken } = {}) {
  const calls = [];
  const client = {
    async send(command) {
      const { Key, Prefix, ContinuationToken } = command.input;
      assert.equal(command.input.Bucket, 'helix-source-bus');
      calls.push({ command: command.constructor.name, key: Key });
      if (command.constructor.name === 'ListObjectsV2Command') {
        assert.equal(Prefix, PREFIX);
        const index = Number(ContinuationToken || 0);
        return {
          Contents: pages[index], IsTruncated: index + 1 < pages.length,
          NextContinuationToken: index + 1 < pages.length && !missingToken ? String(index + 1) : undefined,
        };
      }
      assert.equal(command.constructor.name, 'GetObjectCommand');
      assert.ok(Key.startsWith(PREFIX));
      const entry = pages.flat().find((item) => item.Key === Key);
      if (Key === fail) throw Object.assign(new Error('Stop'), { $metadata: { httpStatusCode: 429 } });
      return {
        ETag: Key === changed ? 'changed' : entry.ETag,
        LastModified: entry.LastModified,
        ContentType: Key.endsWith('.png') ? 'image/png' : 'text/html',
        Metadata: entry.meta,
        Body: { transformToByteArray: async () => Buffer.from('<p>1</p>') },
      };
    },
  };
  return { client, calls };
}

const run = (dir, store, opts = {}) => exportWayBack({
  dir, source: SOURCE, target: TARGET, since: SINCE, storage: store.client, intervalMs: 0,
  fetchImpl() { assert.fail('Storage export must not call the AEM API'); }, ...opts,
});

it('uses physical S3 dates and exact keys for copies, writes and trash without fetching old documents or audit', async (t) => {
  const dir = await directory(t);
  const older = Array.from({ length: 4800 }, (_, i) => row(`/unchanged-${i}.html`, OLD));
  const store = storage([
    [row('/.trash/deleted.html', NOW, { 'doc-path': '/old.html', 'doc-last-modified': OLD.toISOString() }),
      row('/.trash/recreated.html', NOW, { 'doc-path': '/recreated.html' }),
      row('/.versions/doc/audit/audit.jsonl', NOW), row('/.trash/folder/.props', NOW)],
    [row('/.assets/keep_case.html', NOW, { 'doc-last-modified': OLD.toISOString() }),
      row('/copied.png', NOW, { 'doc-last-modified': OLD.toISOString() }), row('/recreated.html', OLD)],
    ...Array.from({ length: 5 }, (_, i) => older.slice(i * 1000, (i + 1) * 1000)),
  ]);
  const manifest = await run(dir, store);
  assert.deepEqual(manifest.documents.map(({ path: file, change }) => [file, change]), [
    ['/.assets/keep_case.html', 'upsert'], ['/copied.png', 'upsert'], ['/old.html', 'deleted'],
  ]);
  assert.deepEqual(store.calls.filter(({ key }) => key !== undefined).map(({ key }) => key).sort(), [
    `${PREFIX}.assets/keep_case.html`, `${PREFIX}.trash/deleted.html`, `${PREFIX}.trash/recreated.html`, `${PREFIX}copied.png`,
  ]);
  assert.equal(store.calls.filter(({ command }) => command === 'ListObjectsV2Command').length, 7);
});

it('reads an explicitly requested older file and does not include deletions', async (t) => {
  const dir = await directory(t);
  const store = storage([[row('/old.html', OLD), row('/.trash/new.html', NOW, { 'doc-path': '/deleted.html' })]]);
  const manifest = await run(dir, store, { files: ['/old.html'] });
  assert.deepEqual(manifest.documents.map(({ path: file }) => file), ['/old.html']);
  assert.deepEqual(store.calls.filter(({ key }) => key !== undefined).map(({ key }) => key), [`${PREFIX}old.html`]);
});

it('refuses writes and deletions that alias an unchanged DA destination', async (t) => {
  const live = row('/section/page.html', OLD);
  const writes = storage([[live, row('/Section/page.html', NOW)]]);
  await assert.rejects(run(await directory(t), writes), /aliases.*section\/page\.html/i);
  const deletes = storage([[live, row('/.trash/upper.html', NOW, { 'doc-path': '/Section/page.html' })]]);
  await assert.rejects(run(await directory(t), deletes), /aliases.*section\/page\.html/i);
});

it('requires a map for an exact source key that DA may already have encoded', async (t) => {
  const store = storage([[row('/annual%20report.html', NOW)]]);
  await assert.rejects(run(await directory(t), store), /percent.*--map/i);
  const manifest = await run(await directory(t), store, { pathMap: { '/annual%20report.html': '/annual report.html' } });
  assert.equal(manifest.documents[0].targetPath, '/annual report.html');
});

it('does not treat an empty prefix as an export or an unidentifiable trash object as a deletion', async (t) => {
  await assert.rejects(run(await directory(t), storage([[]])), /empty source storage/i);
  const store = storage([[row('/.trash/no-original.html', NOW)]]);
  await assert.rejects(run(await directory(t), store), /trash.*original path/i);
});

it('reports a tombstone in an ambiguous cutoff second without allowing a delete', async (t) => {
  const store = storage([[row('/.trash/deleted.html', new Date(SINCE), { 'doc-path': '/old.html' })]]);
  const manifest = await run(await directory(t), store, { since: '2026-08-11T12:00:00.500Z' });
  assert.equal(manifest.documents[0].change, 'refused');
  assert.match(manifest.documents[0].reason, /cutoff second/i);
});

it('leaves no runnable manifest if the object changed between listing and download', async (t) => {
  const dir = await directory(t);
  const store = storage([[row('/changed.html', NOW), row('/untouched.html', NOW)]], { changed: `${PREFIX}changed.html` });
  await assert.rejects(run(dir, store, { intervalMs: 20 }), /changed while exporting/);
  assert.deepEqual(store.calls.filter(({ key }) => key !== undefined).map(({ key }) => key), [`${PREFIX}changed.html`]);
  await assert.rejects(fs.access(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
});

it('refuses a partial inventory rather than assuming an unlisted source path was deleted', async (t) => {
  const dir = await directory(t);
  const store = storage([[row('/.trash/deleted.html', NOW, { 'doc-path': '/old.html' })], [row('/old.html', OLD)]], { missingToken: true });
  await assert.rejects(run(dir, store), /truncated.*continuation token/i);
  assert.equal(store.calls.length, 1);
  await assert.rejects(fs.access(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
});

it('does not fetch another S3 key or publish a manifest after a throttled read', async (t) => {
  const dir = await directory(t);
  const store = storage([[row('/first.html', NOW), row('/second.html', NOW), row('/third.html', NOW)]], { fail: `${PREFIX}first.html` });
  await assert.rejects(run(dir, store, { intervalMs: 20 }), /HTTP 429/);
  assert.deepEqual(store.calls.filter(({ key }) => key !== undefined).map(({ key }) => key), [`${PREFIX}first.html`]);
  await assert.rejects(fs.access(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
});

it('spaces starts globally and never dispatches a queued read after the first 429', async () => {
  let now = 0;
  let timer;
  const reads = paceReads({ intervalMs: 200, now: () => now, sleep: (ms) => {
    now += ms;
    return new Promise((resolve) => { timer = resolve; });
  } });
  const started = [];
  let rejectSecond;
  const one = reads(async () => { started.push(now); });
  const two = reads(() => {
    started.push(now);
    return new Promise((resolve, reject) => { rejectSecond = reject; });
  });
  const three = reads(async () => { started.push(now); });
  const settled = Promise.allSettled([one, two, three]);
  await new Promise(setImmediate);
  timer();
  await new Promise(setImmediate);
  assert.deepEqual(started, [0, 200]);
  const rateLimit = new Error('HTTP 429');
  rejectSecond(rateLimit);
  await new Promise(setImmediate);
  timer();
  assert.deepEqual((await settled).map(({ status }) => status), ['fulfilled', 'rejected', 'rejected']);
  assert.deepEqual(started, [0, 200]);
});

it('spaces HTTP starts even after the SDK releases concurrent credentials', async (t) => {
  const started = [];
  const transport = paceTransport({
    async handle() {
      started.push(performance.now());
      return { response: { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('test')]) } };
    },
  }, 20);
  const credentials = delay(30, { accessKeyId: 'example', secretAccessKey: 'example' });
  const sdk = new S3Client({ region: 'us-east-1', credentials: () => credentials, requestHandler: transport });
  t.after(() => sdk.destroy());
  await Promise.all(['one', 'two', 'three'].map((Key) => sdk.send(new GetObjectCommand({ Bucket: 'example', Key }))));
  assert.equal(started.length, 3);
  assert.ok(started.slice(1).every((start, i) => start - started[i] >= 18));
});

it('aborts an active body read when a second storage request is throttled', async (t) => {
  const first = row('/first.html', NOW);
  const second = row('/second.html', NOW);
  const store = storage([[first, second]], { fail: second.Key });
  const send = store.client.send.bind(store.client);
  let bodyAborted = false;
  store.client.send = async (command, { abortSignal } = {}) => {
    const response = await send(command);
    if (command.input.Key !== first.Key) return response;
    return { ...response, Body: { transformToByteArray: () => new Promise((resolve, reject) => {
      abortSignal.addEventListener('abort', () => {
        bodyAborted = true;
        reject(abortSignal.reason);
      }, { once: true });
    }) } };
  };
  await assert.rejects(run(await directory(t), store, { intervalMs: 10 }), /HTTP 429/);
  assert.ok(bodyAborted);
});
