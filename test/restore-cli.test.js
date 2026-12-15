import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { writeDump } from '../src/dump.js';
import { rewriteImageUrls } from '../src/migration.js';
import { restoreCli } from '../src/restore-cli.js';
import { mediaHash } from '../src/media.js';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const DAM = 'https://dam.example.com/content/dam/';
const busId = 'a'.repeat(58);

// In-memory S3 honoring If-Match, as S3 does for conditional writes.
function fakeS3() {
  const objects = new Map();
  let sequence = 0;
  const racing = new Set();
  const put = (key, { raw, headers = {}, metadata = {} }) => {
    sequence += 1;
    objects.set(key, {
      raw, headers, metadata, etag: `"e${sequence}"`, versionId: `v${sequence}`, lastModified: new Date(Date.now() - 1000 + sequence),
    });
  };
  const client = {
    async send(command) {
      const { input } = command;
      const name = command.constructor.name;
      if (name === 'ListObjectsV2Command') {
        const keys = [...objects.keys()].filter((key) => key.startsWith(input.Prefix)
          && (!input.StartAfter || key > input.StartAfter)).sort();
        return { Contents: keys.map((Key) => ({ Key, Size: 1, LastModified: objects.get(Key).lastModified })), IsTruncated: false };
      }
      const stored = objects.get(`${input.Bucket}|${input.Key}`) || objects.get(input.Key);
      if (name === 'GetObjectCommand') {
        if (!stored) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        return {
          Body: { transformToByteArray: async () => stored.raw }, ETag: stored.etag, VersionId: stored.versionId,
          LastModified: stored.lastModified, Metadata: { ...stored.metadata }, ...stored.headers,
        };
      }
      if (name === 'PutObjectCommand') {
        if (racing.delete(input.Key)) put(input.Key, { ...stored, raw: Buffer.concat([stored.raw]) });
        const current = objects.get(input.Key);
        if (input.IfMatch && current?.etag !== input.IfMatch) {
          throw Object.assign(new Error('PreconditionFailed'), { $metadata: { httpStatusCode: 412 } });
        }
        const {
          Bucket: bucket, Key, Body, Metadata, IfMatch: ifMatch, ...headers
        } = input;
        assert.ok(bucket && ifMatch, 'writes must be conditional');
        put(Key, { raw: Body, headers, metadata: Metadata });
        return { ETag: objects.get(Key).etag, VersionId: objects.get(Key).versionId };
      }
      throw new Error(`Unexpected ${name}`);
    },
  };
  return {
    client, objects, put, racing,
  };
}

const html = (key, s3) => gunzipSync(s3.objects.get(key).raw).toString();

describe('restore-image-urls CLI', () => {
  let dir;
  let s3;
  const run = (args) => restoreCli([...args, '-e', path.join(dir, 'env')], {
    awsAuth: { credentials: () => ({}) },
    createReadClient: () => s3.client,
    createWriteClient: () => s3.client,
    fetchImpl,
  });
  const sources = {
    '/a.html': `<main><img src="${DAM}a.jpg"><picture><source srcset="${DAM}b.png 2x"><img src="${DAM}c.png"></picture></main>`,
    '/b.html': `<main><img src="${DAM}a.jpg"><img src="${DAM}d.jpg"></main>`,
  };
  const version = `<main><img src="${DAM}c.png"></main>`;
  const bytes = {
    'a.jpg': Buffer.from('A'), 'b.png': Buffer.from('B'), 'c.png': Buffer.from('B'), 'd.jpg': Buffer.from('D'),
  };
  const mediaFor = (name) => `./media_${mediaHash(bytes[name])}.${name.split('.')[1]}`;
  const media = new Map(Object.keys(bytes).map((name) => [`${DAM}${name}`, mediaFor(name)]));
  const fetchImpl = async (url) => ({ ok: true, arrayBuffer: async () => bytes[url.slice(DAM.length)] });
  const migrated = (body) => rewriteImageUrls(body, media, 'acme', 'web');
  // The migration stored parse5-serialized HTML; restored objects keep that exact form.
  const serialized = (body) => rewriteImageUrls(body, new Map([['-', '-']]), 'acme', 'web');

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-'));
    await fs.writeFile(path.join(dir, 'env'), '');
    await writeDump(path.join(dir, 'snapshot'), [
      ...Object.entries(sources).map(([rel, body]) => ({ key: `acme/web${rel}`, rel, body: Buffer.from(body), size: body.length })),
      { key: 'acme/web/.da-versions/D1/V1.html', rel: '/.da-versions/D1/V1.html', body: Buffer.from(version), size: version.length },
    ], { snapshotMetadata: {} });
    await fs.writeFile(path.join(dir, 'migration.json'), JSON.stringify({
      dryRun: false, target: 'acme/web', startedAt: new Date(0).toISOString(), finishedAt: new Date(Date.now() + 5000).toISOString(), imageErrors: [],
    }));
    s3 = fakeS3();
    s3.put('helix-config-bus|orgs/acme/sites/web.json', {
      raw: gzipSync(JSON.stringify({ content: { contentBusId: busId } })), headers: { ContentEncoding: 'gzip' },
    });
    const store = (key, body, metadata) => {
      const text = Buffer.from(body);
      s3.put(key, {
        raw: gzipSync(text), headers: { ContentType: 'text/html', ContentEncoding: 'gzip' },
        metadata: { 'doc-id': 'X', 'uncompressed-length': String(text.length), ...metadata },
      });
    };
    store('acme/web/a.html', migrated(sources['/a.html']), { 'da-source-sha256': sha(sources['/a.html']) });
    // Edited on HLX6 after the migration: provenance gone, an author image added.
    store('acme/web/b.html', migrated(sources['/b.html']).replace('</main>', '<p>new<img src="./media_1e.jpg"></p></main>'), {});
    // Version created by HLX6 after the migration, with the media form it writes on save.
    store('acme/web/.versions/Y/U2', `<main><img src="${mediaFor('a.jpg')}#width=8&amp;height=9"></main>`, { 'doc-path-hint': '/b.html' });
    store('acme/web/.versions/X/U1', migrated(version), {
      'da-version-id': 'V1', 'doc-path-hint': '/a.html', 'da-source-sha256': sha(version),
    });
  });
  after(() => fs.rm(dir, { recursive: true, force: true }));

  it('plans without writing, executes one page with backups, and rolls back only its own writes', async () => {
    const before = new Map([...s3.objects].map(([key, value]) => [key, value.etag]));
    const plan = await run([
      'acme/web', '--source-dump', path.join(dir, 'snapshot'), '--migration-report', path.join(dir, 'migration.json'),
      '--prefix', DAM, '-o', path.join(dir, 'plan.json'),
    ]);
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(new Map([...s3.objects].map(([key, value]) => [key, value.etag])), before);
    const byKey = Object.fromEntries(plan.entries.map((entry) => [entry.key, entry]));
    assert.equal(byKey['acme/web/a.html'].state, 'untouched');
    assert.equal(byKey['acme/web/a.html'].replacements.length, 3);
    assert.equal(byKey['acme/web/b.html'].state, 'edited');
    // d.jpg is only used on the edited page: skipped unless its hash is checked.
    assert.deepEqual(byKey['acme/web/b.html'].replacements.map(({ to }) => to), [`${DAM}a.jpg`]);
    assert.deepEqual(byKey['acme/web/b.html'].skipped.map(({ url }) => url), [mediaFor('d.jpg'), './media_1e.jpg']);
    const hashed = await run([
      'acme/web', '--source-dump', path.join(dir, 'snapshot'), '--migration-report', path.join(dir, 'migration.json'),
      '--prefix', DAM, '--fetch-missing', '-o', path.join(dir, 'plan-hashed.json'),
    ]);
    const edited = hashed.entries.find(({ key }) => key === 'acme/web/b.html');
    assert.deepEqual(edited.replacements.map(({ to }) => to), [`${DAM}a.jpg`, `${DAM}d.jpg`]);
    assert.deepEqual(hashed.fetched, { [`${DAM}d.jpg`]: { media: mediaFor('d.jpg').slice(2) } });
    assert.equal(byKey['acme/web/.versions/X/U1'].status, 'restore');
    assert.equal(byKey['acme/web/.versions/Y/U2'].state, 'native-version');
    assert.deepEqual(byKey['acme/web/.versions/Y/U2'].replacements.map(({ to }) => to), [`${DAM}a.jpg`]);

    // One page: its current object and the versions whose doc-path-hint matches.
    const first = await run(['acme/web', '--plan', path.join(dir, 'plan.json'), '-x', '--path', '/a.html', '-o', path.join(dir, 'one.json')]);
    assert.deepEqual(first.counts, { restored: 2 });
    assert.equal(html('acme/web/a.html', s3), serialized(sources['/a.html']));
    assert.equal(html('acme/web/.versions/X/U1', s3), serialized(version));
    const written = s3.objects.get('acme/web/a.html');
    assert.deepEqual(written.headers, { ContentType: 'text/html', ContentEncoding: 'gzip' });
    assert.equal(written.metadata['da-source-sha256'], sha(sources['/a.html']));
    assert.equal(written.metadata['uncompressed-length'], String(Buffer.byteLength(serialized(sources['/a.html']))));
    assert.equal(s3.objects.get('acme/web/b.html').etag, before.get('acme/web/b.html'));

    // An author edit after the plan is never overwritten.
    s3.racing.add('acme/web/b.html');
    const rest = await run(['acme/web', '--plan', path.join(dir, 'plan.json'), '-x', '-o', path.join(dir, 'rest.json')]);
    assert.deepEqual(rest.counts, { 'changed-since-plan': 2, 'changed-concurrently': 1, restored: 1 });
    assert.equal(html('acme/web/.versions/Y/U2', s3), `<main><img src="${DAM}a.jpg"></main>`);

    // Rollback restores exact bytes, but not over a newer edit.
    s3.put('acme/web/.versions/X/U1', { ...s3.objects.get('acme/web/.versions/X/U1') });
    const original = gzipSync(Buffer.from(migrated(sources['/a.html'])));
    const rolledBack = await run(['acme/web', '--rollback', first.backupDir, '-x', '-o', path.join(dir, 'rollback.json')]);
    assert.deepEqual(rolledBack.results.map(({ key, status }) => [key, status]).sort(), [
      ['acme/web/.versions/X/U1', 'changed-since-restore'], ['acme/web/a.html', 'rolled-back'],
    ]);
    assert.ok(gunzipSync(s3.objects.get('acme/web/a.html').raw).equals(gunzipSync(original)));

    // A rollback is itself backed up and can be reverted, here limited to one path.
    const redo = await run(['acme/web', '--rollback', rolledBack.backupDir, '-x', '--path', '/a.html', '-o', path.join(dir, 'redo.json')]);
    assert.deepEqual(redo.results.map(({ status }) => status), ['rolled-back']);
    assert.equal(html('acme/web/a.html', s3), serialized(sources['/a.html']));
    const undo = await run(['acme/web', '--rollback', redo.backupDir, '-x', '-o', path.join(dir, 'undo.json')]);
    assert.deepEqual(undo.results.map(({ status }) => status), ['rolled-back']);
    assert.ok(gunzipSync(s3.objects.get('acme/web/a.html').raw).equals(gunzipSync(original)));
    const ledger = (await fs.readFile(path.join(dir, 'restore-ledger.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(ledger.map(({ mode }) => mode), ['plan', 'plan', 'execute', 'execute', 'rollback', 'rollback', 'rollback']);
    assert.ok(ledger.filter(({ mode }) => mode !== 'plan').every(({ backupDir, revert }) => backupDir && revert.includes(backupDir)));

    // Second pass: an author image added on HLX6 is mapped from evidence, unless the DA source used it as media.
    const authored = `./media_${mediaHash(Buffer.from('Z'))}.png`;
    s3.put('acme/web/c.html', {
      raw: gzipSync(`<main><img src="${mediaFor('d.jpg')}#width=1&#x26;height=2"><img src="${authored}"></main>`),
      headers: { ContentType: 'text/html', ContentEncoding: 'gzip' }, metadata: {},
    });
    await writeDump(path.join(dir, 'snapshot'), [
      ...Object.entries(sources).map(([rel, body]) => ({ key: `acme/web${rel}`, rel, body: Buffer.from(body), size: body.length })),
      { key: 'acme/web/old.html', rel: '/old.html', body: Buffer.from(`<main><img src="${authored}"></main>`), size: 1 },
      // Sources using non-DAM URLs for images whose bytes equal a DAM image, or of unknown bytes.
      { key: 'acme/web/e.html', rel: '/e.html', body: Buffer.from(`<main><img src="https://main--old--acme.aem.live/${mediaFor('d.jpg').slice(2)}"></main>`), size: 1 },
      { key: 'acme/web/f.html', rel: '/f.html', body: Buffer.from('<main><img src="https://elsewhere.example.com/x.png"></main>'), size: 1 },
    ], { snapshotMetadata: {} });
    // Created on HLX6 after the migration (no DA source): hash evidence alone is not used.
    s3.put('acme/web/h.html', {
      raw: gzipSync(`<main><img src="${mediaFor('a.jpg')}"></main>`), headers: { ContentType: 'text/html', ContentEncoding: 'gzip' }, metadata: {},
    });
    for (const name of ['e', 'f']) {
      s3.put(`acme/web/${name}.html`, {
        raw: gzipSync(`<main><img src="${mediaFor('d.jpg')}"></main>`), headers: { ContentType: 'text/html', ContentEncoding: 'gzip' }, metadata: {},
      });
    }
    await fs.writeFile(path.join(dir, 'resolved.json'), JSON.stringify({
      [mediaFor('d.jpg').slice(2, -4)]: `${DAM}d.jpg`, [authored.slice(2, -4)]: `${DAM}z.png`,
      [mediaFor('a.jpg').slice(2, -4)]: { url: `${DAM}a.jpg`, evidence: 'hash' },
    }));
    const mapped = await run([
      'acme/web', '--source-dump', path.join(dir, 'snapshot'), '--migration-report', path.join(dir, 'migration.json'),
      '--prefix', DAM, '--resolved', path.join(dir, 'resolved.json'), '--path', '/c.html', '--path', '/e.html', '--path', '/f.html', '--path', '/h.html',
      '-o', path.join(dir, 'plan-mapped.json'),
    ]);
    const bySourcePath = Object.fromEntries(mapped.entries.map((entry) => [entry.rel, entry]));
    assert.equal(bySourcePath['/e.html'].status, 'no-change');
    assert.deepEqual(bySourcePath['/e.html'].protectedMedia, [mediaFor('d.jpg').slice(2, -4)]);
    assert.equal(bySourcePath['/f.html'].status, 'review');
    assert.match(bySourcePath['/f.html'].issues[0].reason, /unknown bytes/);
    mapped.entries = mapped.entries.filter(({ rel }) => rel === '/c.html');
    assert.deepEqual(Object.keys(mapped.mediaToUrl).sort(), [mediaFor('a.jpg').slice(2, -4), mediaFor('d.jpg').slice(2, -4)].sort());
    assert.equal(bySourcePath['/h.html'].status, 'no-change');
    assert.deepEqual(mapped.entries.map(({ rel, state, replacements }) => [rel, state, replacements.map(({ to }) => to)]),
      [['/c.html', 'mapped', [`${DAM}d.jpg`]]]);

    // Per-object evidence: one media file, a different original URL on each page (b.png and c.png share bytes).
    for (const name of ['i', 'j']) {
      s3.put(`acme/web/${name}.html`, {
        raw: gzipSync(`<main><img src="${mediaFor('b.png')}#width=1&amp;height=1"></main>`), headers: { ContentType: 'text/html', ContentEncoding: 'gzip' }, metadata: {},
      });
    }
    const media = mediaFor('b.png').slice(2, -4);
    await fs.writeFile(path.join(dir, 'objects.json'), JSON.stringify({
      'acme/web/i.html': { [media]: `${DAM}b.png` }, 'acme/web/j.html': { [media]: `${DAM}c.png` },
    }));
    const perObject = await run([
      'acme/web', '--source-dump', path.join(dir, 'snapshot'), '--migration-report', path.join(dir, 'migration.json'),
      '--prefix', DAM, '--resolved-objects', path.join(dir, 'objects.json'), '--path', '/i.html', '--path', '/j.html', '--path', '/h.html',
      '-o', path.join(dir, 'plan-objects.json'),
    ]);
    assert.deepEqual(perObject.entries.map(({ rel, status, replacements }) => [rel, status, replacements.map(({ to }) => to)]), [
      ['/h.html', 'no-change', []], ['/i.html', 'restore', [`${DAM}b.png`]], ['/j.html', 'restore', [`${DAM}c.png`]],
    ]);
    const objectsRun = await run(['acme/web', '--plan', path.join(dir, 'plan-objects.json'), '-x', '-o', path.join(dir, 'objects-run.json')]);
    assert.deepEqual(objectsRun.counts, { restored: 2 });
    assert.equal(html('acme/web/j.html', s3), `<main><img src="${DAM}c.png"></main>`);
    const second = await run(['acme/web', '--plan', path.join(dir, 'plan-mapped.json'), '-x', '-o', path.join(dir, 'mapped.json')]);
    assert.deepEqual(second.counts, { restored: 1 });
    assert.equal(html('acme/web/c.html', s3), `<main><img src="${DAM}d.jpg"><img src="${authored}"></main>`);
    assert.equal(s3.objects.get('acme/web/a.html').metadata['uncompressed-length'], String(Buffer.byteLength(migrated(sources['/a.html']))));
  });
});
