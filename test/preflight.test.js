import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDa } from '../src/classify.js';
import { preflight } from '../src/preflight.js';

const da = (rel, metadata = {}) => ({ rel, ...classifyDa(rel), metadata });
const check = (result, id) => result.checks.find((c) => c.id === id);

describe('preflight', () => {
  it('accepts AVIF images case-insensitively', () => {
    const result = preflight([da('/images/photo.avif'), da('/images/photo.AVIF')]);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'unsupported-extensions').count, 0);
  });
  it('blocks duplicate Markdown and CSV paths, including uppercase extensions', () => {
    for (const extension of ['md', 'MD', 'csv', 'CSV']) {
      const path = `/files/duplicate.${extension}`;
      const result = preflight([da(path, { id: 'U1' }), da(path, { id: 'U2' })]);
      assert.equal(result.ok, false);
      assert.equal(check(result, 'unsupported-extensions').count, 0);
      assert.deepEqual(check(result, 'path-collisions').items, [{ hlx6Path: path, paths: [path, path] }]);
    }
  });
  it('keeps hidden and visible names distinct without rename warnings', () => {
    const entries = [
      da('/.drafts.props'), da('/drafts.props'),
      da('/.drafts/.page.html'), da('/drafts/page.html'),
      da('/.config/settings.json'), da('/.da.json'),
    ];
    assert.equal(entries[0].kind, 'folder');
    assert.equal(entries[0].path, '/.drafts');
    assert.equal(da('/.drafts/.page.html.props').kind, 'props-sidecar');
    const result = preflight(entries);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'path-collisions').count, 0);
    assert.equal(check(result, 'renamed-paths').count, 0);
    assert.equal(check(result, 'unmapped-objects').count, 0);
  });
  it('passes a clean site', () => {
    const result = preflight([
      da('/index.html', { id: 'U1' }),
      da('/folder.props'),
      da('/folder/nested.html', { id: 'U2' }),
      da('/images/logo.png', { id: 'U3' }),
      da('/.da-versions/U1/V1.html'),
      da('/.da-versions/U1/audit.txt'),
    ]);
    assert.equal(result.ok, true);
    assert.ok(result.checks.every((c) => c.count === 0));
  });

  it('treats .da JSON files as ordinary content without a comment-specific blocker', () => {
    const result = preflight([
      da('/index.html', { id: 'U1' }),
      da('/.da/comments/U1/c1.json'),
      da('/.da/comments/U1/c2.json'),
      da('/.da/comments/U2/c1.json'),
    ]);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'comments'), undefined);
    assert.equal(check(result, 'unmapped-objects').count, 0);
  });

  it('lists unsupported files as warnings without blocking', () => {
    const result = preflight([da('/notes.txt', { id: 'U1' }), da('/feed.xml', { id: 'U2' })]);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'unsupported-extensions').severity, 'warning');
    assert.deepEqual(check(result, 'unsupported-extensions').items, ['/notes.txt', '/feed.xml']);
  });

  it('blocks duplicate target paths without renaming', () => {
    const result = preflight([da('/my page.html', { id: 'U1' }), da('/my page.html', { id: 'U2' })]);
    assert.equal(result.ok, false);
    assert.deepEqual(check(result, 'path-collisions').items, [{ hlx6Path: '/my page.html', paths: ['/my page.html', '/my page.html'] }]);
  });

  it('keeps underscore names distinct from hyphen names without rename warnings', () => {
    const result = preflight([
      da('/my_page.html'), da('/my-page.html'), da('/sub_dir.props'),
      da('/.drafts_folder/.page_one.html'),
    ]);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'path-collisions').count, 0);
    assert.equal(check(result, 'renamed-paths').count, 0);
  });

  it('does not treat a folder and a same-named document as a collision', () => {
    const result = preflight([da('/news.props'), da('/news.html', { id: 'U1' })]);
    assert.equal(check(result, 'path-collisions').count, 0);
  });

  it('keeps distinct source names without renames or normalization collisions', () => {
    const result = preflight([
      da('/my page.html'), da('/my-page.html'), da('/My Page.html'),
      da('/jordan%20den%c3%a9.html'), da('/jordan-20den-c3-a9.html'),
      da('/v1.2/Café @2x.PNG'),
    ]);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'path-collisions').count, 0);
    assert.deepEqual(check(result, 'renamed-paths').items, []);
  });

  it('warns about version folders of deleted documents', () => {
    const result = preflight([
      da('/index.html', { id: 'U1' }),
      da('/.da-versions/U1/V1.html'),
      da('/.da-versions/GONE/V1.html'),
      da('/.da-versions/GONE/audit.txt'),
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(check(result, 'orphan-versions').items, ['GONE']);
  });

  it('does not report versions of a trashed document as orphans', () => {
    const result = preflight([
      da('/.trash/old-2026-10-01t15-18-06-624z.html', { id: 'T1' }),
      da('/.da-versions/T1/audit.txt'),
    ]);
    assert.equal(check(result, 'orphan-versions').count, 0);
  });

  it('warns about objects with no hlx6 mapping', () => {
    const result = preflight([da('/img.jpg.props'), da('/.da/other.json')]);
    assert.deepEqual(check(result, 'unmapped-objects').items, ['/img.jpg.props']);
  });

  it('applies normal extension checks to .da files', () => {
    const result = preflight([da('/.da/notes.txt'), da('/.da/anotherfile.json')]);
    assert.equal(result.ok, true);
    assert.deepEqual(check(result, 'unsupported-extensions').items, ['/.da/notes.txt']);
  });

  it('lists unsupported current, trash and version paths without blocking skipped objects', () => {
    const result = preflight([
      da('/index.html'), da('/no-extension'), da('/no-extension'),
      da('/links/site.link'), da('/.trash/old.xml'), da('/.da-versions/id/v1.txt'),
    ]);
    assert.equal(result.ok, true);
    assert.equal(check(result, 'path-collisions').count, 0);
    assert.deepEqual(check(result, 'unsupported-extensions').items, [
      '/no-extension', '/no-extension', '/links/site.link', '/.trash/old.xml', '/.da-versions/id/v1.txt',
    ]);
  });
});
