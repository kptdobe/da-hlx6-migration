import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { buildMigrationPlan, hasStructuredContent } from '../src/migration.js';
import { inspectDestination, runMigration } from '../src/migration-runner.js';
import { classifyDa } from '../src/classify.js';
import { applyStructuredContent, editorPathTransform } from '../src/structured-content.js';

const scope = {
  org: 'kptdobe', daSite: 'sc-da', hlx6Site: 'sc-hlx6',
  write: [{ bucket: 'helix-source-bus', prefix: 'kptdobe/sc-hlx6/' }],
};
const schemaHtml = (schema) => `<body><main><div><pre><code>${JSON.stringify(schema).replace(/"/g, '&quot;')}</code></pre></div></main></body>`;
const row = (key, value) => `<div><div><p>${key}</p></div><div><p>${value}</p></div></div>`;
const scDoc = (title) => `<body><main><div><div class="da-form">${row('x-schema-name', 'book')}${row('title', title)}</div>`
  + `<div class="book">${row('title', title)}</div></div></main></body>`;
const bookSchema = { type: 'object', properties: { title: { type: 'string', minLength: 3 } }, required: ['title'] };
const entries = (rows) => rows.map(([rel, body, metadata = {}]) => ({
  key: `kptdobe/sc-da${rel}`, rel, ...classifyDa(rel), body: Buffer.from(body), metadata,
}));
const sha256 = (body) => createHash('sha256').update(body).digest('hex');

function fakeClient(keys = [], heads = {}) {
  const writes = [];
  return {
    writes,
    async send(command) {
      const name = command.constructor.name;
      if (name === 'ListObjectsV2Command') {
        return { Contents: keys.map((Key) => ({ Key, LastModified: new Date(), Size: 1 })), IsTruncated: false };
      }
      if (name === 'HeadObjectCommand') return { Metadata: heads[command.input.Key] };
      if (name === 'PutObjectCommand') {
        writes.push(command.input);
        return {};
      }
      throw new Error(`Unexpected ${name}`);
    },
  };
}

describe('hasStructuredContent', () => {
  it('ignores sites without SC content and detects schemas or da-form documents', () => {
    const plain = buildMigrationPlan(entries([['/index.html', '<main><div class="da-form">no schema row</div></main>']]), scope);
    assert.equal(hasStructuredContent(plain.objects), false);
    assert.equal(hasStructuredContent(buildMigrationPlan(entries([['/.da/forms/schemas/book.html', schemaHtml(bookSchema)]]), scope).objects), true);
    assert.equal(hasStructuredContent(buildMigrationPlan(entries([['/books/dune.html', scDoc('Dune')]]), scope).objects), true);
  });
});

describe('applyStructuredContent', () => {
  const link = 'https://content.da.live/kptdobe/sc-da/books/dune';
  const rows = [
    ['/.da/forms/schemas/book.html', schemaHtml(bookSchema), { id: 'schema-id' }],
    ['/books/dune.html', scDoc('Dune'), { id: 'dune-id' }],
    ['/books/it.html', scDoc('It'), { id: 'it-id' }],
    ['/index.html', `<main><a href="${link}">Dune</a></main>`, { id: 'index-id' }],
    ['/.trash/old-2026-01-01.html', scDoc('Old'), { id: 'old-id', path: 'sc-da/books/old.html' }],
    ['/.da-versions/dune-id/v1.html', scDoc('Dun'), { path: 'sc-da/books/dune.html' }],
    ['/.da-versions/dune-id/audit.txt', '1000\t[{"email":"a@b.c"}]\t/books/dune.html\tSaved\tv1\n'],
    ['/.da-versions/old-id/audit.txt', '900\t[{"email":"a@b.c"}]\t/books/old.html\n'],
  ];

  it('converts schemas, documents, trash, versions and audit paths and keeps original-body ownership', async () => {
    const source = entries(rows);
    const plan = buildMigrationPlan(source, scope);
    const sc = applyStructuredContent(plan, scope);
    assert.deepEqual(sc.failures, []);
    assert.deepEqual({ ...sc.summary, failures: undefined }, {
      schemas: 1, documents: 2, trash: 1, versions: 1, failed: 0, failures: undefined,
    });
    const keys = plan.objects.map(({ key }) => key);
    assert.ok(keys.includes('kptdobe/sc-hlx6/.da/forms/schemas/book.json'));
    assert.ok(keys.includes('kptdobe/sc-hlx6/books/dune.json'));
    assert.ok(keys.includes('kptdobe/sc-hlx6/.trash/old-2026-01-01.json'));
    assert.ok(keys.includes('kptdobe/sc-hlx6/index.html'));
    assert.deepEqual(sc.warnings.find(({ id }) => id === 'sc-validation-errors').items.map(({ key }) => key),
      ['kptdobe/sc-da/books/it.html']);
    assert.deepEqual(sc.documentFolders, ['/books/']);
    assert.equal(plan.urlRewrites[0].targetUrl, 'https://api.aem.live/kptdobe/sites/sc-hlx6/source/books/dune.json');

    const client = fakeClient();
    await runMigration(plan, { client, scope, execute: true, transformObject: sc.transformObject });
    const written = Object.fromEntries(client.writes.map((input) => [input.Key.replace('kptdobe/sc-hlx6', ''), {
      ...input, text: (input.ContentEncoding === 'gzip' ? gunzipSync(input.Body) : input.Body).toString('utf8'),
    }]));
    assert.deepEqual(JSON.parse(written['/books/dune.json'].text), {
      metadata: { schemaName: 'book', title: 'Dune' }, data: { title: 'Dune' },
    });
    assert.equal(written['/books/dune.json'].ContentType, 'application/json');
    assert.equal(written['/books/dune.json'].Metadata['uncompressed-length'], String(Buffer.byteLength(written['/books/dune.json'].text)));
    assert.equal(written['/books/dune.json'].Metadata['da-source-sha256'], sha256(Buffer.from(scDoc('Dune'))));
    assert.deepEqual(Object.keys(JSON.parse(written['/.da/forms/schemas/book.json'].text).properties), ['metadata', 'data']);
    assert.equal(written['/.trash/old-2026-01-01.json'].Metadata['doc-path'], '/books/old.json');
    const version = Object.values(written).find(({ Key }) => Key.includes('/.versions/') && !Key.includes('/audit/'));
    assert.equal(version.ContentType, 'application/json');
    assert.equal(version.Metadata['doc-path-hint'], '/books/dune.json');
    assert.equal(JSON.parse(version.text).data.title, 'Dun');
    const audits = Object.values(written).filter(({ Key }) => Key.endsWith('/audit/audit.jsonl'));
    assert.deepEqual(audits.map(({ text }) => JSON.parse(text).p).sort(), ['/books/dune.json', '/books/old.json']);
    assert.ok(written['/index.html'].text.includes('https://api.aem.live/kptdobe/sites/sc-hlx6/source/books/dune.json'));

    const heads = Object.fromEntries(client.writes.map(({ Key, Metadata }) => [Key, Metadata]));
    const statuses = await inspectDestination(fakeClient(Object.keys(heads), heads), scope, plan.objects);
    assert.ok([...statuses.values()].every((status) => status === 'exists'));
  });

  it('fails current schemas that cannot be wrapped and collisions, keeps unconvertible history as HTML', () => {
    const plan = buildMigrationPlan(entries([
      ['/.da/forms/schemas/bad.html', schemaHtml({ type: 'string' })],
      ['/books/dune.html', scDoc('Dune')],
      ['/books/dune.json', '{}'],
      ['/.trash/dune-2026-01-01.html', scDoc('Old')],
      ['/.trash/dune-2026-01-01.json', '{}'],
    ]), scope);
    const sc = applyStructuredContent(plan, scope);
    assert.deepEqual(sc.failures.map(({ key }) => key), ['kptdobe/sc-da/.da/forms/schemas/bad.html', 'kptdobe/sc-da/books/dune.html']);
    assert.match(sc.failures[1].error, /collides/);
    assert.deepEqual(sc.warnings.find(({ id }) => id === 'sc-conversion-skipped').items.map(({ key, action }) => [key, action]),
      [['kptdobe/sc-da/.trash/dune-2026-01-01.html', 'kept-html']]);
    assert.ok(plan.objects.some(({ key }) => key === 'kptdobe/sc-hlx6/.trash/dune-2026-01-01.html'));
  });
});

describe('editorPathTransform', () => {
  const orgConfig = { data: { data: [
    { key: 'editor.path', value: '/kptdobe/sc-da/books=https://da.live/form#' },
    { key: 'editor.path', value: '/kptdobe/other=https://da.live/form#' },
  ] } };
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://admin.da.live/config/kptdobe');
    return Response.json(orgConfig);
  };

  it('copies org rules for the site into the site config and retargets prefixes', async () => {
    const transform = editorPathTransform({ scope, documentFolders: ['/books/'], fetchImpl });
    const { rows, warnings, editorPaths } = await transform({
      data: [{ key: 'editor.path', value: '/kptdobe/sc-da/pages=https://da.live/canvas#' }],
    });
    assert.deepEqual(rows.data.map(({ value }) => value), [
      '/kptdobe/sc-hlx6/pages=https://da.live/canvas#',
      '/kptdobe/sc-hlx6/books=https://da.live/form#',
    ]);
    assert.equal(editorPaths.fromOrg.length, 1);
    assert.deepEqual(warnings, []);
  });

  it('warns about SC folders without a form editor rule', async () => {
    const transform = editorPathTransform({
      scope, documentFolders: ['/books/', '/movies/'], fetchImpl: async () => Response.json({ data: orgConfig.data.data, ':type': 'sheet' }),
    });
    const { warnings } = await transform({});
    assert.deepEqual(warnings[0].items, ['/movies/']);
  });
});
