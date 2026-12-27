import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exportWayBack } from '../src/way-back.js';
import { paceReads } from '../src/way-back-storage.js';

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

it('leaves no runnable manifest if the object changed between listing and download', async (t) => {
  const dir = await directory(t);
  const store = storage([[row('/changed.html', NOW)]], { changed: `${PREFIX}changed.html` });
  await assert.rejects(run(dir, store), /changed while exporting/);
  await assert.rejects(fs.access(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
});

it('refuses a partial inventory rather than assuming an unlisted source path was deleted', async (t) => {
  const dir = await directory(t);
  const store = storage([[row('/.trash/deleted.html', NOW, { 'doc-path': '/old.html' })], [row('/old.html', OLD)]], { missingToken: true });
  await assert.rejects(run(dir, store), /truncated.*continuation token/i);
  assert.equal(store.calls.length, 1);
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
