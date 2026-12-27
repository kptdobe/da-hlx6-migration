import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exportWayBack, restoreWayBack } from '../src/way-back.js';
import { convertSource } from '../src/way-back-content.js';
import { writeDump } from '../src/dump.js';

const SOURCE = 'sample/source';
const TARGET = 'sample/target';
const SINCE = '2026-08-11T12:00:00Z';
const OLD = 'Tue, 11 Aug 2026 11:59:55 GMT';
const NOW = 'Tue, 11 Aug 2026 12:05:00 GMT';
const MEDIA = `media_1${'a'.repeat(40)}.png`;
const GUID = '24681012-2468-4246-8246-123456789abc';
const digest = (body) => createHash('sha256').update(body).digest('hex');
const text = (body) => Buffer.from(body);
const entry = (bytes, modified = OLD) => ({ bytes: text(bytes), modified, id: GUID });
const etag = (bytes) => `"${digest(bytes)}"`;

async function directory(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'test-way-back-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  return temp;
}

function legacy(initial = {}, { bridge = false, onRequest } = {}) {
  const files = new Map(Object.entries(initial));
  const calls = [];
  const versions = new Map();
  const fetchImpl = async (url, { method, headers, body } = {}) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'https://admin.da.live');
    assert.ok(headers['user-agent']);
    const [, route, org, site, ...nodes] = pathname.split('/');
    assert.equal(`${org}/${site}`, TARGET);
    const file = `/${nodes.map(decodeURIComponent).join('/')}`;
    calls.push({ method, file, route, headers });
    const substitute = onRequest?.({ method, file, route, files });
    if (substitute) return substitute;
    const native = bridge ? {} : { 'x-da-actions': '/sample=read,write' };
    const current = files.get(file);
    if (route === 'list') return Response.json([], { headers: native });
    if (route === 'versionlist') return Response.json(versions.has(file) ? [versions.get(file)] : []);
    if (route === 'versionsource' && method === 'GET') {
      const version = [...versions.values()].find((v) => v.url.endsWith(file));
      return new Response(version.bytes);
    }
    if (method === 'GET') {
      return current ? new Response(current.bytes, { headers: {
        ...native, 'last-modified': current.modified, etag: `W/${etag(current.bytes)}`, 'x-da-id': current.id,
      } }) : new Response(null, { status: 404, headers: native });
    }
    if (route === 'versionsource') {
      const { label } = JSON.parse(body);
      versions.set(file, { label, url: `/versionsource/${TARGET}/${GUID}/${GUID}${path.extname(file)}`, bytes: current.bytes });
      current.modified = NOW;
      return new Response(null, { status: 201 });
    }
    if (method === 'DELETE') {
      files.delete(file);
      return new Response(null, { status: 204 });
    }
    assert.equal(method, 'PUT');
    assert.ok(body.get('guid'));
    if (current && headers['if-match'] !== etag(current.bytes)) return new Response(null, { status: 412 });
    if (!current) assert.equal(headers['if-none-match'], '*');
    const bytes = Buffer.from(await body.get('data').arrayBuffer());
    const id = body.get('guid');
    files.set(file, { bytes, modified: NOW, id });
    return new Response(null, { status: current ? 200 : 201, headers: { 'x-da-id': id } });
  };
  return { files, calls, fetchImpl, versions };
}

async function bundle(t, documents, options = {}) {
  const dir = await directory(t);
  const manifest = {
    version: 1, source: SOURCE, target: TARGET, since: SINCE, ...options,
    documents: await Promise.all(documents.map(async ({ file, body, ...row }) => {
      const record = { path: file, targetPath: file, change: 'upsert', contentType: 'text/html', ...row };
      if (body !== undefined) {
        record.sha256 = digest(body);
        await fs.writeFile(path.join(dir, record.sha256), body);
      }
      return record;
    })),
  };
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

const run = (dir, remote, options = {}) => restoreWayBack({
  dir, target: TARGET, fetchImpl: remote.fetchImpl, intervalMs: 0, ...options,
});
const apply = (dir, remote, options) => run(dir, remote, { execute: true, legacyReady: true, creates: true, ...options });

it('dry run reports what would change, ignores identical files, and never calls a mutation', async (t) => {
  const remote = legacy({ '/same.html': entry('same'), '/newer.html': entry('author edit', NOW) });
  const dir = await bundle(t, [
    { file: '/new.html', body: 'new' }, { file: '/same.html', body: 'same' },
    { file: '/newer.html', body: 'old' }, { file: '/removed.html', change: 'deleted' },
  ]);
  assert.deepEqual((await run(dir, remote)).map(({ status }) => status), ['create', 'unchanged', 'conflict', 'skip-delete']);
  assert.ok(remote.calls.every(({ method }) => method === 'GET'));
  await assert.rejects(run(dir, remote, { execute: true }), /legacy-ready/);
});

it('refuses a bridged response before trying to write even a new file', async (t) => {
  const remote = legacy({}, { bridge: true });
  const dir = await bundle(t, [{ file: '/new.html', body: 'new' }]);
  await assert.rejects(apply(dir, remote), /legacy DA/);
  assert.ok(remote.calls.every(({ method }) => method === 'GET'));
});

it('versions and verifies an overwrite, restores exact bytes at encoded and mapped paths, and lists preview paths', async (t) => {
  const remote = legacy({ '/index.html': entry('old') });
  const binary = Buffer.from([0, 128, 255]);
  const dir = await bundle(t, [
    { file: '/index.html', body: 'new' },
    { file: '/renamed.png', targetPath: '/.assets/a #%.png', body: binary, contentType: 'image/png' },
    { file: '/rows.json', body: '{":type":"multi-sheet"}', contentType: 'application/json' },
  ]);
  assert.deepEqual((await apply(dir, remote)).map(({ status }) => status), ['written', 'written', 'written']);
  assert.equal(remote.files.get('/index.html').bytes.toString(), 'new');
  assert.deepEqual(remote.files.get('/.assets/a #%.png').bytes, binary);
  assert.match(remote.versions.get('/index.html').label, /Before Helix 6 rollback/);
  assert.equal(remote.versions.get('/index.html').bytes.toString(), 'old');
  assert.equal(remote.calls.find(({ method, file }) => method === 'PUT' && file === '/index.html').headers['if-match'], etag('old'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'force-preview.json'))), { forceUpdate: true, paths: ['/', '/rows.json'], deleted: [] });
  assert.deepEqual((await apply(dir, remote)).map(({ status }) => status), ['unchanged', 'unchanged', 'unchanged']);
});

it('keeps an author edit made before the read or between the version and conditional write', async (t) => {
  const remote = legacy({ '/recent.html': entry('author edit', NOW), '/race.html': entry('first') }, {
    onRequest: ({ method, file, files }) => {
      if (method === 'PUT' && file === '/race.html') files.set(file, entry('racing edit', NOW));
    },
  });
  const dir = await bundle(t, [{ file: '/recent.html', body: 'wanted' }, { file: '/race.html', body: 'wanted' }]);
  assert.deepEqual((await apply(dir, remote)).map(({ status }) => status), ['conflict', 'conflict']);
  assert.equal(remote.files.get('/recent.html').bytes.toString(), 'author edit');
  assert.equal(remote.files.get('/race.html').bytes.toString(), 'racing edit');
});

it('does not overwrite an unversionable asset or delete without the extra flag', async (t) => {
  const remote = legacy({ '/art.svg': entry('<svg/>'), '/old.html': entry('old') });
  const dir = await bundle(t, [
    { file: '/art.svg', body: '<svg><g/></svg>', contentType: 'image/svg+xml' },
    { file: '/old.html', change: 'deleted' },
  ]);
  assert.deepEqual((await apply(dir, remote)).map(({ status }) => status), ['refused', 'skip-delete']);
  assert.deepEqual((await apply(dir, remote, { deletes: true })).map(({ status }) => status), ['refused', 'refused']);
  const deletion = await bundle(t, [{ file: '/old.html', change: 'deleted' }]);
  assert.deepEqual((await apply(deletion, remote, { deletes: true })).map(({ status }) => status), ['deleted']);
  assert.ok(!remote.files.has('/old.html'));
  assert.equal(remote.files.get('/art.svg').bytes.toString(), '<svg/>');
});

it('requires approval of new paths because DA may have deleted them during the switch', async (t) => {
  const remote = legacy();
  const dir = await bundle(t, [{ file: '/maybe-deleted.html', body: 'new' }]);
  assert.deepEqual((await apply(dir, remote, { creates: false })).map(({ status }) => status), ['refused']);
  assert.ok(remote.calls.every(({ method }) => method === 'GET'));
});

it('halts at 429, and resumes without redoing a confirmed write or snapshot', async (t) => {
  let limited = true;
  const remote = legacy({ '/second.html': entry('old') }, {
    onRequest: ({ method, file }) => method === 'PUT' && file === '/second.html' && limited
      ? new Response(null, { status: 429, headers: { 'retry-after': '60' } }) : undefined,
  });
  const dir = await bundle(t, [{ file: '/first.html', body: 'first' }, { file: '/second.html', body: 'second' }, { file: '/third.html', body: 'third' }]);
  await assert.rejects(apply(dir, remote), /429.*60/);
  assert.ok(!remote.files.has('/third.html'));
  limited = false;
  assert.deepEqual((await apply(dir, remote)).map(({ status }) => status), ['unchanged', 'written', 'written']);
  assert.equal(remote.calls.filter(({ method, file }) => method === 'PUT' && file === '/first.html').length, 1);
  assert.equal(remote.calls.filter(({ method, route }) => method === 'POST' && route === 'versionsource').length, 1);
});

it('does not recreate a missing document after a previous confirmed write', async (t) => {
  const remote = legacy();
  const dir = await bundle(t, [{ file: '/created.html', body: 'new' }]);
  assert.equal((await apply(dir, remote))[0].status, 'written');
  remote.files.delete('/created.html');
  assert.equal((await apply(dir, remote))[0].status, 'conflict');
  assert.equal(remote.calls.filter(({ method }) => method === 'PUT').length, 1);
});

it('stops if DA accepts a write but the stored bytes differ', async (t) => {
  const remote = legacy({}, {
    onRequest: ({ method, file, files }) => {
      if (method === 'GET' && files.has(file)) files.get(file).bytes = text('not the requested content');
    },
  });
  const dir = await bundle(t, [{ file: '/created.html', body: 'new' }]);
  await assert.rejects(apply(dir, remote), /read-back differed/);
  await assert.rejects(fs.access(path.join(dir, 'force-preview.json')), { code: 'ENOENT' });
});

it('refuses ambiguous destinations and corrupt bundle content before the first request', async (t) => {
  const remote = legacy();
  const aliased = await bundle(t, [{ file: '/a.html', targetPath: '/X.html', body: 'x' }, { file: '/b.html', targetPath: '/x.html', body: 'y' }]);
  await assert.rejects(apply(aliased, remote), /duplicate DA path/i);
  const corrupt = await bundle(t, [{ file: '/valid.html', body: 'from export' }]);
  await fs.writeFile(path.join(corrupt, digest('from export')), 'edited locally');
  await assert.rejects(apply(corrupt, remote), /checksum/);
  assert.equal(remote.calls.length, 0);
});

it('keeps markup and picture candidates, maps same-site links, and preserves JSON numeric precision', () => {
  const source = `https://api.aem.live/sample/sites/source/source`;
  const options = { source: SOURCE, target: TARGET };
  const html = `<body><main><div><custom-tag data-x="a"></custom-tag><picture><source srcset='./${MEDIA} 2x, https://external.example/b.png 3x'><img src="./${MEDIA}#width=4&amp;height=6"></picture><a href="${source}/index.html">Home</a></div></main></body>`;
  const output = convertSource(text(html), 'text/html', options).toString();
  const media = `https://main--source--sample.aem.page/${MEDIA}`;
  assert.match(output, /<custom-tag data-x="a"><\/custom-tag>/);
  assert.ok(output.includes(`${media} 2x, https://external.example/b.png 3x`));
  assert.ok(output.includes(`${media}#width=4&amp;height=6`));
  assert.match(output, /href="https:\/\/content\.da\.live\/sample\/target\/index\.html"/);
  const sheet = `{":type":"multi-sheet","A":{"data":[{"path":"${source}/one.json","id":9007199254740993}]}}`;
  assert.equal(convertSource(text(sheet), 'application/json', options).toString(), sheet.replace(source, 'https://content.da.live/sample/target'));
  assert.deepEqual(convertSource(Buffer.from([0, 128, 255]), 'image/png', options), Buffer.from([0, 128, 255]));
});

it('keeps image dimensions when reusing an original and restores JSON image and folder URLs', () => {
  const media = `https://main--source--sample.aem.page/${MEDIA}`;
  const original = 'https://content.da.live/sample/target/.assets/photo.png';
  const options = { source: SOURCE, target: TARGET, imageMappings: [{ url: original, mediaUrl: media }] };
  const html = `<p><img src="./${MEDIA}#width=4&amp;height=6"></p>`;
  assert.equal(convertSource(text(html), 'text/html', options).toString(), `<p><img src="${original}#width=4&amp;height=6"></p>`);
  const sheet = JSON.stringify({ folder: 'https://api.aem.live/sample/sites/source/source/docs/', image: `./${MEDIA}?width=30` });
  assert.deepEqual(JSON.parse(convertSource(text(sheet), 'application/json', options)), {
    folder: 'https://admin.da.live/list/sample/target/docs/', image: `${media}?width=30`,
  });
});

it('exports edited source including hidden folders and accepts only real tombstones as deletions', async (t) => {
  const dir = path.join(await directory(t), 'export');
  const list = (name, date = NOW) => ({ name, 'last-modified': date, 'content-type': 'text/html', 'doc-id': GUID });
  const folder = (name) => ({ name, 'content-type': 'application/folder' });
  const listing = {
    '/': [list('edit.html'), list('copy.html', OLD), list('unchanged.html', OLD), folder('.assets/'), folder('.trash/')],
    '/.assets/': [list('hidden.html')],
    '/.trash/': [list('gone.html'), list('recreated.html'), list('old-trash.html', OLD)],
  };
  const fetched = [];
  const fetchImpl = async (url, { method }) => {
    assert.equal(method, 'GET');
    const x = new URL(url);
    assert.equal(x.origin, 'https://api.aem.live');
    const file = x.pathname.slice(`/sample/sites/source/source`.length);
    fetched.push(file);
    if (listing[file]) return Response.json(listing[file]);
    if (file === '/copy.html/.history') return Response.json({ entries: [{ operation: 'copy', timestamp: Date.parse(NOW) }] });
    if (file === '/unchanged.html/.history') return Response.json({ entries: [] });
    if (file === '/.trash/old-trash.html/.history') return Response.json({ entries: [{ operation: 'trash', timestamp: Date.parse(NOW) }] });
    if (['/gone.html', '/old-trash.html'].includes(file)) return new Response(null, { status: 404 });
    const original = { '/.trash/gone.html': '/gone.html', '/.trash/recreated.html': '/recreated.html', '/.trash/old-trash.html': '/old-trash.html' }[file];
    return new Response('<p>Hello</p>', { headers: {
      'content-type': 'text/html', 'last-modified': NOW, 'x-doc-id': GUID, ...(original && { 'x-doc-path': original }),
    } });
  };
  const manifest = await exportWayBack({ dir, source: SOURCE, target: TARGET, since: SINCE, fetchImpl, intervalMs: 0 });
  assert.deepEqual(manifest.documents.map(({ path: file, change }) => [file, change]), [
    ['/.assets/hidden.html', 'upsert'], ['/copy.html', 'upsert'], ['/edit.html', 'upsert'], ['/gone.html', 'deleted'], ['/old-trash.html', 'deleted'],
  ]);
  assert.ok(!fetched.includes('/unchanged.html'));
  assert.ok(fetched.includes('/.trash/old-trash.html/.history'));
});

it('continues past an invalid trash folder and records it outside the restore documents', async (t) => {
  const dir = path.join(await directory(t), 'export');
  const refused = '/.trash/old--2026-08-11/';
  const reason = '[admin] Invalid folder path';
  const folder = (name) => ({ name, 'content-type': 'application/folder' });
  const document = (name) => ({ name, 'last-modified': NOW, 'content-type': 'text/html', 'doc-id': GUID });
  const fetchImpl = async (url, { method }) => {
    assert.equal(method, 'GET');
    const file = new URL(url).pathname.slice('/sample/sites/source/source'.length);
    if (file === '/') return Response.json([document('edit.html')]);
    if (file === '/edit.html') return new Response('<p>Edit</p>', { headers: { 'content-type': 'text/html', 'x-doc-id': GUID } });
    if (file === '/.trash/') return Response.json([folder('old--2026-08-11/'), folder('recent/')]);
    if (file === refused) return new Response('', { status: 400, headers: { 'x-error': reason } });
    if (file === '/.trash/recent/') return Response.json([document('gone.html')]);
    if (file === '/.trash/recent/gone.html') return new Response('<p>Old</p>', {
      headers: { 'content-type': 'text/html', 'x-doc-id': GUID, 'x-doc-path': '/gone.html' },
    });
    if (file === '/gone.html') return new Response(null, { status: 404 });
    assert.fail(`Unexpected ${file}`);
  };
  const manifest = await exportWayBack({ dir, source: SOURCE, target: TARGET, since: SINCE, fetchImpl, intervalMs: 0 });
  assert.deepEqual(manifest.documents.map(({ path: file, change }) => [file, change]), [
    ['/edit.html', 'upsert'], ['/gone.html', 'deleted'],
  ]);
  assert.deepEqual(manifest.uncheckedFolders, [{ path: refused, status: 400, reason }]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')), manifest);
});

it('records a refused explicit parent once and still exports other requested files', async (t) => {
  const dir = path.join(await directory(t), 'export');
  const calls = [];
  const refused = '/old--folder/';
  const reason = '[admin] Invalid folder path';
  const fetchImpl = async (url) => {
    const file = new URL(url).pathname.slice('/sample/sites/source/source'.length);
    calls.push(file);
    if (file === refused) return new Response('', { status: 400, headers: { 'x-error': reason } });
    if (file === '/') return Response.json([{ name: 'valid.html', 'content-type': 'text/html', 'doc-id': GUID }]);
    if (file === '/valid.html') return new Response('<p>Edit</p>', { headers: { 'content-type': 'text/html', 'x-doc-id': GUID } });
    assert.fail(`Unexpected ${file}`);
  };
  const manifest = await exportWayBack({
    dir, source: SOURCE, target: TARGET, since: SINCE, fetchImpl, intervalMs: 0,
    files: [`${refused}a.html`, '/valid.html', `${refused}b.html`],
  });
  assert.deepEqual(calls, [refused, '/', '/valid.html']);
  assert.deepEqual(manifest.documents.map((row) => row.path), ['/valid.html']);
  assert.deepEqual(manifest.uncheckedFolders, [{ path: refused, status: 400, reason }]);
});

it('still stops without a manifest on other HTTP errors', async (t) => {
  const errors = [
    { status: 400, reason: '[admin] Bad request' },
    { status: 403, reason: '[admin] Invalid folder path' },
    { status: 429, reason: '[admin] Invalid folder path' },
    { status: 500, reason: '[admin] Invalid folder path' },
  ];
  for (const { status, reason } of errors) {
    const dir = path.join(await directory(t), 'export');
    const fetchImpl = async (url) => (url.endsWith('/source/')
      ? Response.json([{ name: 'folder/', 'content-type': 'application/folder' }])
      : new Response('', { status, headers: { 'x-error': reason } }));
    await assert.rejects(exportWayBack({ dir, source: SOURCE, target: TARGET, since: SINCE, fetchImpl, intervalMs: 0 }), new RegExp(`HTTP ${status}`));
    await assert.rejects(fs.access(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
  }
});

it('does not export bytes from a different source key after the API normalizes the URL', async (t) => {
  const dir = path.join(await directory(t), 'export');
  const fetchImpl = async (url) => (url.endsWith('/source/')
    ? Response.json([{ name: 'a_b.html', 'content-type': 'text/html', 'doc-id': GUID }])
    : new Response('wrong file', { headers: { 'x-doc-id': 'different', 'content-type': 'text/html' } }));
  await assert.rejects(exportWayBack({ dir, source: SOURCE, target: TARGET, since: SINCE, files: ['/a_b.html'], fetchImpl, intervalMs: 0 }), /document ID.*snapshot/i);
  await assert.rejects(fs.access(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
});

it('requires a matching Helix 6 dump and refuses structured documents instead of writing them as sheets', async (t) => {
  const tmp = await directory(t);
  const snapshot = path.join(tmp, 'snapshot');
  const body = Buffer.from('{"metadata":{"schemaName":"test"},"data":{"name":"Example"}}');
  const entry = { key: `${SOURCE}/form.json`, rel: '/form.json', kind: 'sheet', contentType: 'application/json', body };
  const options = { source: SOURCE, target: TARGET, since: SINCE, files: ['/form.json'], snapshot };
  await writeDump(snapshot, [entry], { snapshotMetadata: { backend: 'da', org: 'sample', site: 'source' } });
  await assert.rejects(exportWayBack({ ...options, dir: path.join(tmp, 'wrong') }), /not a Helix 6 dump/);
  await writeDump(snapshot, [entry], { snapshotMetadata: { backend: 'hlx6', org: 'sample', site: 'source' } });
  const dir = path.join(tmp, 'right');
  const out = await exportWayBack({ ...options, dir });
  assert.equal(out.documents[0].change, 'refused');
  const remote = legacy();
  assert.deepEqual((await apply(dir, remote)).map(({ status }) => status), ['refused']);
  assert.ok(remote.calls.every(({ method }) => method === 'GET'));
});
