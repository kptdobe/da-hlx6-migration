import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMigrationPlan, collectImageUrls, collectExternalImageUrls, damImagePrefix, externalImageUrlPrefixes, firstEmail, parseAudit, rewriteImageUrls,
} from '../src/migration.js';
import { classifyDa } from '../src/classify.js';
import { rewriteDaUrls, rewriteDaBody } from '../src/da-urls.js';

const entry = (path, body, metadata = {}) => {
  const rel = path;
  return {
    key: `kptdobe/sample-content-da${rel}`,
    rel,
    ...classifyDa(rel),
    body: Buffer.from(body),
    metadata,
  };
};
const scope = { org: 'kptdobe', daSite: 'sample-content-da', hlx6Site: 'sample-content-hlx6-migrated' };

describe('DA URL rewriting', () => {
  const crossScope = { ...scope, daOrg: 'adobecom' };
  const api = 'https://api.aem.live/kptdobe/sites/sample-content-hlx6-migrated';

  it('maps content documents, sheets, directories and supported admin routes across owners/sites', () => {
    const cases = [
      ['https://content.da.live/adobecom/sample-content-da/library/blocks/columns', `${api}/source/library/blocks/columns.html`],
      ['https://content.da.live/adobecom/sample-content-da/library/blocks.json', `${api}/source/library/blocks.json`],
      ['https://content.da.live/adobecom/sample-content-da/', `${api}/source/index.html`],
      ['https://content.da.live/adobecom/sample-content-da/docs/', `${api}/source/docs/index.html`],
      ['https://content.da.live/adobecom/sample-content-da/encoded%20name.html?x=a%2Fb&y=2#section%20one', `${api}/source/encoded%20name.html?x=a%2Fb&y=2#section%20one`],
      ['https://admin.da.live/source/adobecom/sample-content-da/.tags/data.json?x=1#data', `${api}/source/.tags/data.json?x=1#data`],
      ['https://admin.da.live/source/adobecom/sample-content-da/a.json?x=%28)&y=a,b#anchor]', `${api}/source/a.json?x=%28)&y=a,b#anchor]`],
      ['https://admin.da.live/list/adobecom/sample-content-da/.tags', `${api}/source/.tags/`],
      ['https://admin.da.live/list/adobecom/sample-content-da/', `${api}/source/`],
      ['https://admin.da.live/config/adobecom/sample-content-da', `${api}/config/editor/da.json`],
      ['https://admin.da.live/api/source/adobecom/sample-content-da/index.html', `${api}/source/index.html`],
      ['//content.da.live/adobecom/sample-content-da/a.svg', `${api}/source/a.svg`],
    ];
    for (const [source, target] of cases) {
      assert.deepEqual(rewriteDaUrls(source, crossScope), {
        value: target, rewrites: [{ url: source, targetUrl: target }], unsupported: [],
      });
    }
  });

  it('leaves other sites, owners, published URLs and lookalike hosts untouched', () => {
    const text = [
      'https://admin.da.live/source/adobecom/shared-site/.da/translate-keys.json',
      'https://content.da.live/adobecom/sample-content-da-other/a.html',
      'https://content.da.live/other-owner/sample-content-da/a.html',
      'https://main--sample-content-da--adobecom.aem.live/icons/a.svg',
      'https://content.da.live.evil.example/adobecom/sample-content-da/a.html',
      'https://evil-content.da.live/adobecom/sample-content-da/a.html',
      'https://admin.da.live/list/adobecom',
    ].join('\n');
    assert.deepEqual(rewriteDaUrls(text, crossScope), { value: text, rewrites: [], unsupported: [] });
  });

  it('rewrites embedded HTML/SVG references without changing markup, escaping or surrounding punctuation', () => {
    const source = 'https://content.da.live/adobecom/sample-content-da';
    const text = `<a href="${source}/docs?x=1&amp;y=2#part">[block](${source}/library/blocks/hero)</a><image href="${source}/image(1).svg"/>`;
    for (const contentType of ['text/html', 'image/svg+xml']) {
      const body = Buffer.from(text);
      const result = rewriteDaBody({ body, contentType, key: 'test' }, crossScope);
      assert.equal(result.body.toString(), `<a href="${api}/source/docs.html?x=1&amp;y=2#part">[block](${api}/source/library/blocks/hero.html)</a><image href="${api}/source/image(1).svg"/>`);
      assert.equal(result.rewrites.length, 3);
      assert.equal(body.toString(), text);
    }
  });

  it('decodes JSON string escapes while preserving non-string bytes and numeric precision', () => {
    const text = String.raw`{
  "large": 9007199254740993123, "untouched": "\u0061",
  "data": [{"path":"https:\/\/content.da.live\/adobecom\/sample-content-da\/library\/blocks\/columns"}],
  "nested": "\u0068ttps://admin.da.live/source/adobecom/sample-content-da/.tags/tags.json"
}
`;
    const result = rewriteDaBody({ body: Buffer.from(text), contentType: 'application/json', key: 'sheet.json' }, crossScope);
    assert.equal(result.body.toString(), `{
  "large": 9007199254740993123, "untouched": "\\u0061",
  "data": [{"path":"${api}/source/library/blocks/columns.html"}],
  "nested": "${api}/source/.tags/tags.json"
}
`);
    assert.equal(result.rewrites.length, 2);
    const unchanged = Buffer.from(' { "data": [], "label": "\\u0061" }\n');
    assert.equal(rewriteDaBody({ body: unchanged, contentType: 'application/json', key: 'sheet.json' }, crossScope).body, unchanged);
  });

  it('fails explicitly with the source key when a URL-bearing JSON string has invalid escaping', () => {
    const body = Buffer.from(String.raw`{"path":"https://content.da.live/adobecom/sample-content-da/\q"}`);
    assert.throws(() => rewriteDaBody({
      body, contentType: 'application/json', key: 'adobecom/sample-content-da/library/blocks.json',
    }, crossScope), /Invalid JSON string in adobecom\/sample-content-da\/library\/blocks.json/);
  });

  it('keeps unmappable same-site admin URLs and reports their source keys in the plan', () => {
    const url = 'https://admin.da.live/versionsource/kptdobe/sample-content-da/doc-id/version-id.html';
    const source = entry('/library/blocks.json', JSON.stringify({ data: [{ path: url }] }));
    const plan = buildMigrationPlan([source], scope);
    assert.equal(plan.objects[0].body, source.body);
    assert.deepEqual(plan.urlRewrites, []);
    const warning = plan.warnings.find(({ id }) => id === 'unrewritten-da-urls');
    assert.equal(warning.count, 1);
    assert.equal(warning.items[0].key, source.key);
    assert.equal(warning.items[0].url, url);
    assert.match(warning.items[0].reason, /versionsource/);
  });

  it('does not alter binary media or generated audit records containing DA URLs', () => {
    const body = Buffer.concat([Buffer.from([0, 255]), Buffer.from('https://content.da.live/adobecom/sample-content-da/image.png')]);
    for (const contentType of ['image/png', 'application/pdf', 'application/x-ndjson']) {
      assert.deepEqual(rewriteDaBody({ body, contentType, key: 'test' }, crossScope), { body, rewrites: [], unsupported: [] });
    }
  });
});

describe('parseAudit', () => {
  it('extracts version timestamp, author and id from DA audit TSV', () => {
    const result = parseAudit(Buffer.from('1790864951605\t[{"email":"a@example.com"}]\t/index.html\tPublished\t123e4567-e89b-12d3-a456-426614174000\n'));
    assert.deepEqual(result, [{
      timestamp: 1790864951605,
      user: 'a@example.com',
      users: ['a@example.com'],
      path: '/index.html',
      label: 'Published',
      versionId: '123e4567-e89b-12d3-a456-426614174000',
    }]);
  });
  it('returns anonymous for malformed user JSON', () => {
    assert.equal(firstEmail('invalid'), 'anonymous');
  });
  it('reads legacy three/four-column rows and preserves every actor and version ID', () => {
    const result = parseAudit(Buffer.from([
      '1000\t[{"email":"Alice@Example.com"},{"email":"bob@example.com"}]\tsample-content-da/Old Name.html',
      '2000\t[]\t/Old Name.html\tlegacy-version\r',
      '3000\t[]\t/New Name.html\tPublished\tnew-version',
      '',
    ].join('\n')));
    assert.deepEqual(result.map(({ users, label, versionId }) => ({ users, label, versionId })), [
      { users: ['alice@example.com', 'bob@example.com'], label: '', versionId: '' },
      { users: [], label: '', versionId: 'legacy-version' },
      { users: [], label: 'Published', versionId: 'new-version' },
    ]);
  });
});

describe('buildMigrationPlan', () => {
  it('skips unsupported current, trash and version objects while reporting every source key', () => {
    const plan = buildMigrationPlan([
      entry('/index.html', '<main>event</main>'), entry('/folder.props', '{}'),
      entry('/notes.txt', 'notes'), entry('/links/site.link', 'link'),
      entry('/no-extension', 'unknown'), entry('/.trash/old.xml', 'xml'),
      entry('/.da-versions/id/v1.txt', 'old notes'),
    ], scope);
    assert.deepEqual(plan.objects.map(({ key }) => key).sort(), [
      'kptdobe/sample-content-hlx6-migrated/index.html',
      'kptdobe/sample-content-hlx6-migrated/folder/.props',
    ].sort());
    assert.deepEqual(plan.excluded.filter(({ reason }) => reason === 'unsupported-extension'), [
      { key: 'kptdobe/sample-content-da/notes.txt', kind: 'media', reason: 'unsupported-extension' },
      { key: 'kptdobe/sample-content-da/links/site.link', kind: 'media', reason: 'unsupported-extension' },
      { key: 'kptdobe/sample-content-da/no-extension', kind: 'media', reason: 'unsupported-extension' },
      { key: 'kptdobe/sample-content-da/.trash/old.xml', kind: 'trash', reason: 'unsupported-extension' },
      { key: 'kptdobe/sample-content-da/.da-versions/id/v1.txt', kind: 'version', reason: 'unsupported-extension' },
    ]);
    const warning = plan.warnings.find(({ id }) => id === 'unsupported-extensions');
    assert.equal(warning.severity, 'warning');
    assert.equal(warning.count, 5);
    assert.ok(plan.objects.every(({ contentType }) => contentType));
  });
  it('preserves AVIF bytes and uses image/avif without gzip for current, trash and version objects', () => {
    const body = Buffer.from([0, 255, 128, 42]);
    const plan = buildMigrationPlan([
      entry('/images/photo.avif', body, { id: 'avif-id' }),
      entry('/images/photo.AVIF', body),
      entry('/.trash/photo.avif', body),
      entry('/.da-versions/avif-id/v1.avif', body),
    ], scope);
    assert.equal(plan.objects.length, 4);
    assert.deepEqual(plan.excluded, []);
    assert.equal(plan.objects.find(({ sourceKey }) => sourceKey.endsWith('/images/photo.avif')).key,
      'kptdobe/sample-content-hlx6-migrated/images/photo.avif');
    assert.equal(plan.objects.find(({ sourceKey }) => sourceKey.endsWith('/images/photo.AVIF')).key,
      'kptdobe/sample-content-hlx6-migrated/images/photo.AVIF');
    assert.equal(plan.objects.find(({ kind }) => kind === 'trash').key,
      'kptdobe/sample-content-hlx6-migrated/.trash/photo.avif');
    for (const object of plan.objects) {
      assert.equal(object.contentType, 'image/avif');
      assert.equal(object.contentEncoding, undefined);
      assert.deepEqual(object.body, body);
    }
  });
  for (const [extension, contentType, path, text] of [
    ['md', 'text/markdown', '/.da/agent/memory', '# Memory\r\nhttps://content.da.live/kptdobe/sample-content-da/index.html\r\n'],
    ['csv', 'text/csv', '/media/tagging-sheet', 'name,value\r\n"one,two","three""four"\r\nurl,https://content.da.live/kptdobe/sample-content-da/index.html\r\n'],
  ]) {
    it(`preserves ${extension} paths and bytes for current, trash and version objects`, () => {
      const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
      const current = entry(`${path}.${extension}`, body, { id: `${extension}-id` });
      const uppercase = entry(`${path}.${extension.toUpperCase()}`, body);
      const trash = entry(`/.trash/old.${extension}`, body, { path: `sample-content-da${path}.${extension}` });
      const version = entry(`/.da-versions/${extension}-id/v1.${extension}`, body, {
        path: `sample-content-da${path}.${extension}`,
      });
      const empty = entry(`/empty.${extension}`, '');
      const sources = [current, uppercase, trash, version, empty];
      const plan = buildMigrationPlan(sources, scope);
      assert.equal(plan.objects.length, sources.length);
      assert.deepEqual(plan.excluded, []);
      assert.deepEqual(plan.warnings, []);
      const bySource = new Map(plan.objects.map((object) => [object.sourceKey, object]));
      for (const source of sources) {
        const object = bySource.get(source.key);
        assert.equal(object.contentType, contentType);
        assert.equal(object.contentEncoding, undefined);
        assert.deepEqual(object.body, source.body);
        assert.equal(object.metadata['uncompressed-length'], String(source.body.length));
      }
      const target = 'kptdobe/sample-content-hlx6-migrated';
      assert.equal(bySource.get(current.key).key, `${target}${path}.${extension}`);
      assert.equal(bySource.get(uppercase.key).key, `${target}${path}.${extension.toUpperCase()}`);
      assert.equal(bySource.get(trash.key).key, `${target}/.trash/old.${extension}`);
      assert.equal(bySource.get(trash.key).metadata['doc-path'], `${path}.${extension}`);
      const versionObject = bySource.get(version.key);
      assert.equal(versionObject.key, `${target}/.versions/${bySource.get(current.key).docId}/${versionObject.versionUlid}`);
      assert.equal(versionObject.metadata['doc-path-hint'], `${path}.${extension}`);
    });
  }
  it('maps trashed folder markers to child JSON markers while preserving original paths and identity', () => {
    const metadata = { id: 'folder-id', path: 'sample-content-da/en_us/index', timestamp: '1790864889099' };
    const plan = buildMigrationPlan([
      entry('/en_us/index.props', '{}', metadata),
      entry('/.trash/en_us/index-2026-10-08t13-42-58-539z.props', '{}', metadata),
      entry('/.trash/.drafts-2026-10-08t13-42-58-539z.props', '{}', {
        id: 'hidden-folder-id', path: 'sample-content-da/.drafts',
      }),
    ], scope);
    const objects = Object.fromEntries(plan.objects.map((object) => [object.key, object]));
    const folder = objects['kptdobe/sample-content-hlx6-migrated/en_us/index/.props'];
    const trash = objects['kptdobe/sample-content-hlx6-migrated/.trash/en_us/index-2026-10-08t13-42-58-539z/.props'];
    assert.equal(trash.kind, 'trash');
    assert.equal(trash.contentType, 'application/json');
    assert.equal(trash.contentEncoding, 'gzip');
    assert.equal(trash.body.toString(), '{}');
    assert.equal(trash.metadata['doc-path'], '/en_us/index');
    assert.equal(trash.metadata['doc-id'], folder.metadata['doc-id']);
    assert.equal(trash.metadata['da-id'], 'folder-id');
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.trash/.drafts-2026-10-08t13-42-58-539z/.props'].metadata['doc-path'], '/.drafts');
    assert.deepEqual(plan.excluded, []);
  });
  it('preserves hidden folder markers and file names in target keys', () => {
    const plan = buildMigrationPlan([
      entry('/.drafts.props', '{}'),
      entry('/.drafts/.page.html', '<main>hidden</main>'),
      entry('/.config/.settings.json', '{}'),
      entry('/.drafts/.page.html.props', '{}'),
    ], scope);
    const objects = Object.fromEntries(plan.objects.map((object) => [object.key, object]));
    assert.equal(plan.objects.length, 3);
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.drafts/.props'].kind, 'folder');
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.drafts/.page.html'].contentType, 'text/html');
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.config/.settings.json'].contentType, 'application/json');
    assert.deepEqual(plan.excluded, [{
      key: 'kptdobe/sample-content-da/.drafts/.page.html.props', kind: 'props-sidecar',
    }]);
    assert.equal(plan.warnings.some((warning) => warning.id === 'renamed-paths'), false);
    assert.deepEqual(plan.warnings.find((warning) => warning.id === 'unmapped-objects').items,
      ['/.drafts/.page.html.props']);
  });
  it('maps document, sheet, binary, folder marker, trash and version objects', () => {
    const audit = entry('/.da-versions/doc-id/audit.txt', '1790864951605\t[{"email":"author@example.com"}]\t/index.html\tPublished\tversion-id\n');
    const rows = [
      entry('/index.html', '<html><main>Hi</main></html>', { id: 'doc-id', timestamp: '1790864889099', users: '[{"email":"author@example.com"}]' }),
      entry('/sample.json', '{"data":[]}', { id: 'sheet-id', timestamp: '1790864889099' }),
      entry('/.da/config.json', '{"contentBusId":"fixed-id"}', { id: 'da-config-id' }),
      entry('/images/a.jpg', 'imagebytes', { id: 'media-id' }),
      entry('/folder.props', '{}'),
      entry('/.trash/old.html', '<main>old</main>', { id: 'trash-id', path: 'sample-content-da/original.html', timestamp: '1790864889099' }),
      entry('/.da-versions/doc-id/version-id.html', '<main>Hi</main>', { label: 'Published', path: 'sample-content-da/index.html', timestamp: '1790864889099', users: '[{"email":"author@example.com"}]' }),
      audit,
    ];
    const plan = buildMigrationPlan(rows, scope);
    const bySource = Object.fromEntries(plan.objects.map((object) => [object.sourceKey, object]));
    const doc = bySource['kptdobe/sample-content-da/index.html'];
    assert.equal(doc.key, 'kptdobe/sample-content-hlx6-migrated/index.html');
    assert.equal(doc.contentEncoding, 'gzip');
    assert.equal(doc.metadata['last-modified-by'], 'author@example.com');
    assert.ok(doc.metadata['doc-id']);
    const daConfig = bySource['kptdobe/sample-content-da/.da/config.json'];
    assert.equal(daConfig.key, 'kptdobe/sample-content-hlx6-migrated/.da/config.json');
    assert.equal(daConfig.contentType, 'application/json');
    assert.equal(daConfig.contentEncoding, 'gzip');
    assert.equal(plan.excluded.some((item) => item.key.endsWith('/.da/config.json')), false);
    const image = bySource['kptdobe/sample-content-da/images/a.jpg'];
    assert.equal(image.contentEncoding, undefined);
    assert.equal(image.contentType, 'image/jpeg');
    assert.equal(bySource['kptdobe/sample-content-da/folder.props'].key, 'kptdobe/sample-content-hlx6-migrated/folder/.props');
    assert.equal(bySource['kptdobe/sample-content-da/.trash/old.html'].metadata['doc-path'], '/original.html');
    const version = bySource['kptdobe/sample-content-da/.da-versions/doc-id/version-id.html'];
    assert.equal(version.key, `kptdobe/sample-content-hlx6-migrated/.versions/${doc.metadata['doc-id']}/${version.versionUlid}`);
    assert.equal(version.metadata['version-by'], 'author@example.com');
    assert.equal(version.metadata['version-comment'], 'Published');
    const history = bySource[audit.key];
    assert.equal(history.key, `kptdobe/sample-content-hlx6-migrated/.versions/${doc.docId}/audit/audit.jsonl`);
    const activity = JSON.parse(history.body.toString());
    assert.equal(activity.snapshot, version.versionUlid);
    assert.equal(activity.op, 'version');
    assert.equal(plan.excluded.some((item) => item.kind === 'audit'), false);
  });

  it('migrates active and archived audit segments without truncating history or changing IDs on reruns', () => {
    const archived = Array.from({ length: 500 }, (_, index) => (
      `${1000 + index}\t[{"email":"Alice@Example.com"},{"email":"bob@example.com"}]\tsample-content-da/Old Name.html\t\t`
    )).join('\n');
    const rows = [
      entry('/New Name.html', '<main>new</main>', { id: 'doc-id', timestamp: '4000' }),
      entry('/.da-versions/doc-id/audit.txt', '3000\t[]\t/New Name.html\tPublished\tv1\n'),
      entry('/.da-versions/doc-id/audit-1499.txt', `${archived}\n`),
      entry('/.da-versions/doc-id/audit-2000.txt', '2000\t[]\t/Old Name.html\n'),
      entry('/.da-versions/doc-id/v1.html', '<main>old</main>', { timestamp: '2500' }),
    ];
    const plan = buildMigrationPlan(rows, scope);
    const document = plan.objects.find(({ kind }) => kind === 'doc');
    const version = plan.objects.find(({ kind }) => kind === 'version');
    const histories = plan.objects.filter(({ kind }) => kind === 'audit');
    assert.equal(histories.length, 3);
    assert.equal(plan.excluded.length, 0);
    const prefix = `kptdobe/sample-content-hlx6-migrated/.versions/${document.docId}/audit/`;
    const archives = histories.filter(({ key }) => !key.endsWith('/audit.jsonl'))
      .sort((a, b) => a.key.localeCompare(b.key));
    assert.match(archives[0].key.slice(prefix.length), /^0000000000001000-[A-Z0-9]+\.jsonl$/);
    assert.match(archives[1].key.slice(prefix.length), /^0000000000002000-[A-Z0-9]+\.jsonl$/);
    const activities = histories.flatMap(({ body }) => body.toString().trim().split('\n').map((line) => JSON.parse(line)));
    assert.equal(activities.length, 502);
    assert.equal(new Set(activities.map(({ id }) => id)).size, 502);
    const first = JSON.parse(archives[0].body.toString().split('\n')[0]);
    assert.deepEqual(first, {
      v: 1, id: first.id, t: 1000, op: 'edit',
      u: ['alice@example.com', 'bob@example.com'], p: '/Old Name.html',
    });
    const active = histories.find(({ key }) => key.endsWith('/audit.jsonl'));
    const saved = JSON.parse(active.body.toString());
    assert.equal(saved.snapshot, version.versionUlid);
    assert.equal(saved.label, 'Published');
    assert.equal(saved.t, 3000);
    assert.deepEqual(saved.u, []);
    assert.equal(saved.p, '/New Name.html');
    for (const history of histories) {
      assert.equal(history.docId, document.docId);
      assert.equal(history.contentType, 'application/x-ndjson');
      assert.equal(history.contentEncoding, 'gzip');
      assert.equal(history.metadata['da-id'], 'doc-id');
      assert.equal(Number(history.metadata['uncompressed-length']), history.body.length);
      assert.ok(history.body.toString().endsWith('\n'));
    }
    const repeated = buildMigrationPlan([...rows].reverse(), scope);
    for (const history of histories) {
      assert.deepEqual(repeated.objects.find(({ key }) => key === history.key), history);
    }
    assert.equal(repeated.objects.find(({ kind }) => kind === 'doc').docId, document.docId);
  });

  it('keeps audit-only histories and attaches orphan/trash history to the migrated document identity', () => {
    const plan = buildMigrationPlan([
      entry('/.trash/gone.html', '<main/>', { id: 'trash' }),
      entry('/.da-versions/trash/audit.txt', '2000\t[]\t/gone.html\n'),
      entry('/.da-versions/orphan/v1.html', '<main/>'),
      entry('/.da-versions/orphan/audit-3000.txt', '3000\t[]\t/orphan.html\tv1\n'),
      entry('/.da-versions/audit-only/audit.txt', '4000\t[]\t/purged.html\n'),
    ], scope);
    const objects = new Map(plan.objects.map((object) => [object.sourceKey, object]));
    const get = (rel) => objects.get(`kptdobe/sample-content-da${rel}`);
    assert.equal(get('/.da-versions/trash/audit.txt').docId, get('/.trash/gone.html').docId);
    const history = get('/.da-versions/orphan/audit-3000.txt');
    const version = get('/.da-versions/orphan/v1.html');
    assert.equal(history.docId, version.docId);
    assert.equal(JSON.parse(history.body.toString()).snapshot, version.versionUlid);
    assert.equal(JSON.parse(get('/.da-versions/audit-only/audit.txt').body.toString()).op, 'edit');
    assert.equal(plan.objects.filter(({ kind }) => kind === 'version').length, 1);
  });

  it('retains events whose snapshots are missing or unsupported and reports the omitted links', () => {
    const audit = entry('/.da-versions/id/audit.txt', [
      '0\t[]\t/index.html\tAvailable\tv0',
      '1000\t[]\t/index.html\tMissing\tmissing',
      '2000\t[]\t/index.html\tUnsupported\tv2',
    ].join('\n'));
    const plan = buildMigrationPlan([
      audit,
      entry('/.da-versions/id/v0.html', '<main/>', { timestamp: '500' }),
      entry('/.da-versions/id/v2.txt', 'unsupported'),
    ], scope);
    const activities = plan.objects.find(({ kind }) => kind === 'audit')
      .body.toString().trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(activities[0].snapshot.startsWith('0000000000'));
    assert.ok(activities.every(({ op }) => op === 'version'));
    assert.deepEqual(activities.slice(1).map(({ snapshot, label }) => ({ snapshot, label })), [
      { snapshot: undefined, label: 'Missing' }, { snapshot: undefined, label: 'Unsupported' },
    ]);
    assert.deepEqual(plan.warnings.find(({ id }) => id === 'audit-snapshots-not-migrated'), {
      id: 'audit-snapshots-not-migrated', severity: 'warning',
      description: 'Audit events retained without snapshot links because their versions were not migrated',
      count: 2,
      items: ['missing', 'v2'].map((versionId) => ({ key: audit.key, versionId, action: 'omitted-snapshot' })),
    });
  });

  it('preserves empty segments and rejects unavailable audit bodies', () => {
    const empty = buildMigrationPlan([
      entry('/.da-versions/id/audit.txt', ''), entry('/.da-versions/id/audit-1000.txt', ''),
    ], scope).objects;
    assert.equal(empty.length, 2);
    assert.ok(empty.every(({ body }) => body.length === 0));
    assert.equal(new Set(empty.map(({ key }) => key)).size, 2);
    const missing = entry('/.da-versions/id/audit.txt', '');
    delete missing.body;
    assert.throws(() => buildMigrationPlan([missing], scope), /Missing DA audit body/);
  });

  it('skips malformed audit records individually and records original lines and locations for analysis', () => {
    const invalid = [
      'not-a-row', 'bad\t[]\t/index.html', '\t[]\t/index.html',
      '1000\tinvalid\t/index.html', '1000\t{}\t/index.html',
      '1000\t[{}]\t/index.html', '1000\t[]\t', '1000\t[]\t/.versions/a.html',
    ];
    const audit = entry('/.da-versions/id/audit.txt', [
      '1000\t[]\t/index.html', '', ...invalid, '2000\t[]\t/index.html\tPublished\tv1',
    ].join('\n'));
    const plan = buildMigrationPlan([
      audit, entry('/.da-versions/id/v1.html', '<main/>'),
      entry('/.da-versions/id/audit-500.txt', 'broken archive row\n500\t[]\t/old.html\n'),
    ], scope);
    const activities = plan.objects.find(({ sourceKey }) => sourceKey === audit.key)
      .body.toString().trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(activities.map(({ t, op }) => ({ t, op })), [
      { t: 1000, op: 'edit' }, { t: 2000, op: 'version' },
    ]);
    assert.equal(activities[1].snapshot, plan.objects.find(({ kind }) => kind === 'version').versionUlid);
    const warning = plan.warnings.find(({ id }) => id === 'malformed-audit-records');
    assert.equal(warning.severity, 'warning');
    assert.equal(warning.count, invalid.length + 1);
    assert.deepEqual(warning.items.slice(0, -1).map(({ key, line, record, action }) => ({ key, line, record, action })),
      invalid.map((record, index) => ({ key: audit.key, line: index + 3, record, action: 'skipped-record' })));
    assert.ok(warning.items.every(({ error }) => typeof error === 'string' && error));
    assert.equal(warning.items.at(-1).line, 1);
    assert.equal(warning.items.at(-1).key.endsWith('/audit-500.txt'), true);
    const allInvalid = buildMigrationPlan([entry('/.da-versions/id/audit.txt', 'bad\n')], scope);
    assert.equal(allInvalid.objects[0].body.length, 0);
    assert.equal(allInvalid.warnings.find(({ id }) => id === 'malformed-audit-records').count, 1);
  });

  it('migrates .da content and comment files through the ordinary content path', () => {
    const rows = [
      entry('/.da/anotherfile.json', '{"data":[]}'),
      entry('/.da/comments/doc/comment.json', '{"text":"comment"}'),
      entry('/.da/page.html', '<main>page</main>'),
      entry('/.da/folder.props', '{}'),
    ];
    const plan = buildMigrationPlan(rows, scope);
    const objects = Object.fromEntries(plan.objects.map((object) => [object.key, object]));
    assert.equal(plan.objects.length, 4);
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.da/anotherfile.json'].body.toString(), '{"data":[]}');
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.da/comments/doc/comment.json'].contentType, 'application/json');
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.da/page.html'].contentType, 'text/html');
    assert.equal(objects['kptdobe/sample-content-hlx6-migrated/.da/folder/.props'].kind, 'folder');
    assert.deepEqual(plan.excluded, []);
    assert.deepEqual(plan.warnings, []);
  });

  it('rejects duplicate source paths', () => {
    const rows = [entry('/my page.html', '<main/>'), entry('/my page.html', '<main/>')];
    assert.throws(() => buildMigrationPlan(rows, scope), /preflight failed: path-collisions/);
  });

  it('uses literal source names for current content and folder markers', () => {
    const paths = ['/My Folder/Café @2x%20(1).PNG', '/v1.2/release.notes.JSON',
      '/my page.html', '/my-page.html', '/jordan%20den%c3%a9.html'];
    const plan = buildMigrationPlan([
      ...paths.map((path) => entry(path, 'content')),
      entry('/My Folder.props', '{}'),
    ], scope);
    assert.deepEqual(plan.objects.map(({ key }) => key).sort(), [
      ...paths.map((path) => `kptdobe/sample-content-hlx6-migrated${path}`),
      'kptdobe/sample-content-hlx6-migrated/My Folder/.props',
    ].sort());
    assert.deepEqual(plan.warnings, []);
  });

  it('preserves underscores in target content and folder keys without false collisions', () => {
    const plan = buildMigrationPlan([
      entry('/.drafts_folder.props', '{}'),
      entry('/.drafts_folder/.page_one.html', '<main/>'),
      entry('/my_page.html', '<main/>'),
      entry('/my-page.html', '<main/>'),
    ], scope);
    assert.deepEqual(plan.objects.map(({ key }) => key).sort(), [
      'kptdobe/sample-content-hlx6-migrated/.drafts_folder/.props',
      'kptdobe/sample-content-hlx6-migrated/.drafts_folder/.page_one.html',
      'kptdobe/sample-content-hlx6-migrated/my_page.html',
      'kptdobe/sample-content-hlx6-migrated/my-page.html',
    ].sort());
    assert.deepEqual(plan.warnings, []);
  });
});

describe('image URL handling', () => {
  const html = '<main><img src="https://content.da.live/kptdobe/sample/images/a.jpg"><picture><source srcset="https://content.da.live/kptdobe/sample/images/a.jpg 1x, https://main--sample--kptdobe.aem.page/media_b.jpg 2x"></picture><img src="https://images.example/external.jpg"><img src="./media_existing.png"></main>';
  it('collects all image references for audits without applying the upload policy', () => {
    assert.deepEqual(collectImageUrls(html), [
      'https://content.da.live/kptdobe/sample/images/a.jpg',
      'https://main--sample--kptdobe.aem.page/media_b.jpg',
      'https://images.example/external.jpg',
      './media_existing.png',
    ]);
    assert.deepEqual(collectImageUrls('<template><img src="https://images.example/a.jpg?width=1&amp;crop=2"></template>'),
      ['https://images.example/a.jpg?width=1&crop=2']);
  });
  it('collects images except the target-site, relative-media and Dynamic Media keep rules', () => {
    assert.deepEqual(collectExternalImageUrls(html, 'kptdobe', 'sample'), [
      'https://content.da.live/kptdobe/sample/images/a.jpg',
      'https://images.example/external.jpg',
    ]);
    assert.deepEqual(collectExternalImageUrls('<img src="https://main--sample--kptdobe.aem.live/media_c.jpg">', 'kptdobe', 'sample'),
      []);
    assert.deepEqual(collectExternalImageUrls('<img src="./media_a.jpg"><img src="https://any.example/adobe/dynamicmedia/deliver/image.jpg">', 'kptdobe', 'sample'), []);
  });
  it('rewrites successful uploads but preserves already-target image references', () => {
    const result = rewriteImageUrls(html, new Map([
      ['https://content.da.live/kptdobe/sample/images/a.jpg', './media_a.jpg'],
      ['https://main--sample--kptdobe.aem.page/media_b.jpg', './media_b.jpg'],
      ['https://images.example/external.jpg', './media_external.jpg'],
    ]), 'kptdobe', 'sample');
    assert.match(result, /src="\.\/media_a\.jpg"/);
    assert.match(result, /srcset="\.\/media_a\.jpg 1x, https:\/\/main--sample--kptdobe\.aem\.page\/media_b\.jpg 2x"/);
    assert.match(result, /src="\.\/media_existing\.png"/);
    assert.match(result, /src="\.\/media_external\.jpg"/);
  });
  it('keeps the image size of a replacement in src and srcset', () => {
    const result = rewriteImageUrls(html, new Map([
      ['https://content.da.live/kptdobe/sample/images/a.jpg', './media_a.jpg#width=2048&height=1434'],
    ]), 'kptdobe', 'sample');
    assert.match(result, /src="\.\/media_a\.jpg#width=2048&amp;height=1434"/);
    assert.match(result, /srcset="\.\/media_a\.jpg#width=2048&amp;height=1434 1x, /);
    assert.deepEqual(collectExternalImageUrls(result, 'kptdobe', 'sample'), ['https://images.example/external.jpg']);
  });
  it('keeps images matching the site externalImageUrlPrefixes even when a replacement exists', () => {
    const prefixes = ['https://images.example/'];
    assert.deepEqual(collectExternalImageUrls(html, 'kptdobe', 'sample', prefixes),
      ['https://content.da.live/kptdobe/sample/images/a.jpg']);
    const result = rewriteImageUrls(html, new Map([
      ['https://images.example/external.jpg', './media_external.jpg'],
    ]), 'kptdobe', 'sample', prefixes);
    assert.match(result, /src="https:\/\/images\.example\/external\.jpg"/);
  });
  it('suggests a kept prefix for DAM-looking image URLs only', () => {
    assert.equal(damImagePrefix('https://www.edc.ca/content/dam/edc/en/a.jpg'), 'https://www.edc.ca/content/dam/');
    assert.equal(damImagePrefix('https://www.example.com/Content/DAM/x/a.png?w=1'), 'https://www.example.com/Content/DAM/');
    assert.equal(damImagePrefix('https://dam.example.com/is/image/hero'), 'https://dam.example.com/');
    assert.equal(damImagePrefix('https://my-dam.example.com/a.png'), 'https://my-dam.example.com/');
    for (const url of ['https://www.amsterdam.nl/a.jpg', 'https://www.example.com/adam/a.jpg', 'https://www.example.com/images/dam',
      './media_1ab.jpg', 'data:image/png;base64,AA', 'not a url']) {
      assert.equal(damImagePrefix(url), undefined, url);
    }
  });

  it('resolves externalImageUrlPrefixes with site, profile, then org precedence', () => {
    const config = (value) => ({ features: { html2md: { externalImageUrlPrefixes: value } } });
    assert.deepEqual(externalImageUrlPrefixes(config('https://a/'), config(['https://b/'])), ['https://a/']);
    assert.deepEqual(externalImageUrlPrefixes({}, null, config(['https://c/', ''])), ['https://c/']);
    assert.deepEqual(externalImageUrlPrefixes(config([]), config(['https://b/'])), []);
    assert.deepEqual(externalImageUrlPrefixes({}, null, null), []);
  });

  it('keeps source-site media delivery URLs unchanged until uploaded', () => {
    const source = '<main><img src="https://main--sample--kptdobe.aem.page/media_image.jpg#width=320"><source srcset="https://main--sample--kptdobe.aem.live/media_other.png 2x"></main>';
    const result = rewriteImageUrls(source, new Map(), 'kptdobe', 'sample');

    assert.equal(result, source);
  });

  it('collects non-kept references consistently with API POST selection', () => {
    const urls = [
      'https://content.da.live/kptdobe/sample-other/image.jpg',
      'https://content.da.live/other/sample/image.jpg',
      'https://content.da.live.evil.example/kptdobe/sample/image.jpg',
      'https://main--sample--kptdobe.aem.page.evil.example/image.jpg',
      'https://branch--sample--kptdobe.aem.page/image.jpg',
      'https://main--other--kptdobe.aem.live/image.jpg',
      'https://main--sample--other.aem.page/image.jpg',
      'http://main--sample--kptdobe.aem.page/image.jpg',
      'https://content.da.live:8443/kptdobe/sample/image.jpg',
      '/images/local.jpg', 'data:image/png;base64,abc',
    ];
    const source = urls.map((url) => `<img src="${url}">`).join('');
    assert.deepEqual(collectExternalImageUrls(source, 'kptdobe', 'sample'), urls);
  });

  it('keeps absolute media URLs for other sites and non-media paths', () => {
    const source = '<main><img src="https://main--other--kptdobe.aem.page/media_image.jpg"><img src="https://main--sample--other.aem.live/media_image.jpg"><img src="https://main--sample--kptdobe.aem.page/images/image.jpg"></main>';
    const result = rewriteImageUrls(source, new Map(), 'kptdobe', 'sample');

    assert.match(result, /https:\/\/main--other--kptdobe\.aem\.page\/media_image\.jpg/);
    assert.match(result, /https:\/\/main--sample--other\.aem\.live\/media_image\.jpg/);
    assert.match(result, /https:\/\/main--sample--kptdobe\.aem\.page\/images\/image\.jpg/);
  });
});