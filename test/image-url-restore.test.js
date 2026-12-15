import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rewriteImageUrls } from '../src/migration.js';
import {
  applyRestore, imageTokens, mediaName, planRestore, verifyRestore,
} from '../src/image-url-restore.js';

const org = 'acme';
const site = 'web';
const prefix = 'https://dam.example.com/content/dam/';
const dam = (name) => `${prefix}${name}`;
const damToMedia = new Map([
  [dam('a.jpg'), 'media_1aa.jpg'],
  [dam('b.png'), 'media_1bb.png'],
  [dam('b-copy.png'), 'media_1bb.png'],
  [dam('q.jpg?x=1&y=2'), 'media_1cc.jpg'],
]);
const replacements = new Map([...damToMedia].map(([url, media]) => [url, `./${media}`]));
const migrate = (html) => rewriteImageUrls(html, replacements, org, site);
const options = { prefix, damToMedia, org, site };
const urls = (html) => imageTokens(html).map(({ url }) => url);

function restore(sourceHtml, targetHtml, mode = 'positional') {
  const plan = planRestore({ ...options, sourceHtml, targetHtml, mode });
  const after = plan.status === 'restore' ? applyRestore(targetHtml, plan.replacements) : targetHtml;
  return { plan, after };
}

describe('image URL restore', () => {
  const source = `<body><main><div>
    <p><img src="${dam('a.jpg')}" alt="A"></p>
    <picture><source srcset="${dam('b.png')} 1x, ${dam('a.jpg')} 2x" type="image/webp"><img src="${dam('b-copy.png')}"></picture>
    <p><img src="${dam('q.jpg?x=1&amp;y=2')}"><img src="${dam('a.jpg')}"></p>
    <p><img src="https://other.example.com/x.jpg"><img src="./media_1dd.jpg"><img src="${dam('missing.jpg')}"></p>
  </div></main></body>`;

  it('restores every migrated DAM reference of an untouched object, changing nothing else', () => {
    const target = migrate(source);
    assert.ok(!target.includes(prefix + 'a.jpg'));
    const { plan, after } = restore(source, target);
    assert.equal(plan.status, 'restore');
    assert.equal(plan.replacements.length, 6);
    assert.deepEqual(verifyRestore(target, after, plan.replacements), []);
    assert.deepEqual(urls(after), urls(source));
    assert.ok(after.includes(`src="${dam('q.jpg?x=1&amp;y=2')}"`));
    // Only the URL spans differ: reverting them yields the stored body byte for byte.
    let shift = 0;
    const spans = [...plan.replacements].sort((a, b) => a.start - b.start).map((item) => {
      const span = { ...item, at: item.start + shift };
      shift += item.raw.length - item.from.length;
      return span;
    });
    const reverted = spans.reverse().reduce((text, { at, raw, from }) => {
      assert.equal(text.slice(at, at + raw.length), raw);
      return text.slice(0, at) + from + text.slice(at + raw.length);
    }, after);
    assert.equal(reverted, target);
  });

  it('is idempotent', () => {
    const { after } = restore(source, migrate(source));
    assert.equal(planRestore({ ...options, sourceHtml: source, targetHtml: after, mode: 'positional' }).status, 'no-change');
  });

  it('keeps image-only distinct URLs apart even when they share one media file', () => {
    const { plan, after } = restore(source, migrate(source));
    assert.equal(plan.status, 'restore');
    assert.ok(after.includes(`srcset="${dam('b.png')} 1x, ${dam('a.jpg')} 2x"`));
    assert.ok(after.includes(`<img src="${dam('b-copy.png')}">`));
  });

  it('requires review when the image count changed since the migration', () => {
    const target = migrate(source).replace('<img src="./media_1dd.jpg">', '');
    const { plan } = restore(source, target);
    assert.equal(plan.status, 'review');
    assert.match(plan.issues[0].reason, /image count differs/);
  });

  it('requires review when a position holds a different image than the mapping says', () => {
    const target = migrate(source).replace('./media_1aa.jpg', './media_1ff.jpg');
    const { plan } = restore(source, target);
    assert.equal(plan.status, 'review');
    assert.match(plan.issues[0].reason, /media differs from mapping/);
  });

  it('restores edited objects only where one source URL matches, leaving author images', () => {
    const target = migrate(source)
      .replace('<p><img src="https://other.example.com/x.jpg">', '<p>new text <img src="./media_1ee.jpg"><img src="https://other.example.com/x.jpg">')
      .replace(`<picture><source srcset="./media_1bb.png 1x, ./media_1aa.jpg 2x" type="image/webp"><img src="./media_1bb.png"></picture>`, '');
    const { plan, after } = restore(source, target, 'local');
    assert.equal(plan.status, 'restore');
    assert.deepEqual(verifyRestore(target, after, plan.replacements), []);
    assert.ok(after.includes('<img src="./media_1ee.jpg">'));
    assert.ok(after.includes(`<img src="${dam('a.jpg')}" alt="A">`));
    assert.deepEqual(plan.skipped.map(({ url }) => url), ['./media_1ee.jpg', './media_1dd.jpg']);
  });

  it('requires review for an edited object whose media file maps to several of its source URLs', () => {
    const target = migrate(source).replace('<img src="./media_1aa.jpg" alt="A">', '');
    const { plan } = restore(source, target, 'local');
    assert.equal(plan.status, 'review');
    assert.deepEqual(plan.issues.map(({ candidates }) => candidates?.sort()), [
      [dam('b-copy.png'), dam('b.png')], [dam('b-copy.png'), dam('b.png')],
    ]);
  });

  it('encodes for the attribute quoting and refuses unsafe unquoted values', () => {
    const quotedSource = `<main><img src='${dam('a.jpg')}'><img src=${dam('a.jpg')}></main>`;
    const quoted = restore(quotedSource, "<main><img src='./media_1aa.jpg'><img src=./media_1aa.jpg></main>");
    assert.equal(quoted.after, `<main><img src='${dam('a.jpg')}'><img src=${dam('a.jpg')}></main>`);
    const unsafe = restore(`<main><img src="${dam('q.jpg?x=1&amp;y=2')}"></main>`, '<main><img src=./media_1cc.jpg></main>');
    assert.equal(unsafe.plan.status, 'review');
    assert.match(unsafe.plan.issues[0].reason, /unquoted/);
  });

  it('only treats site media references as restorable', () => {
    assert.equal(mediaName('./media_1aa.jpg', { org, site }), 'media_1aa.jpg');
    assert.equal(mediaName('https://main--web--acme.aem.live/media_1aa.jpg', { org, site }), 'media_1aa.jpg');
    assert.equal(mediaName('https://main--other--acme.aem.live/media_1aa.jpg', { org, site }), undefined);
    assert.equal(mediaName('./media_1aa.jpg?width=750', { org, site }), undefined);
  });

  it('restores media references HLX6 saved with a dimension fragment, including escaped srcset', () => {
    const sourceHtml = `<main><img src="${dam('a.jpg')}"><picture><source srcset="${dam('b.png')} 2x"></picture></main>`;
    const targetHtml = '<main><p>edited</p><img src="./media_1aa.jpg#width=768&amp;height=398"><picture><source srcset="./media_1bb.png#width=1&amp;height=2 2x"></picture></main>';
    const { plan, after } = restore(sourceHtml, targetHtml, 'local');
    assert.equal(plan.status, 'restore');
    assert.deepEqual(verifyRestore(targetHtml, after, plan.replacements), []);
    assert.equal(after, `<main><p>edited</p><img src="${dam('a.jpg')}"><picture><source srcset="${dam('b.png')} 2x"></picture></main>`);
    assert.equal(mediaName('./media_1aa.jpg#width=1&height=2&x=1', { org, site }), undefined);
  });

  it('maps remaining media references from site-wide evidence in a second pass', () => {
    const targetHtml = '<main><img src="./media_1ee.jpg#width=1&amp;height=2"><img src="./media_1ff.png"><img src="https://x.example/y.png"></main>';
    const mediaToUrl = new Map([['media_1ee', dam('e.jpg')], ['media_1ff', 'https://elsewhere.example.com/f.png']]);
    const plan = planRestore({
      targetHtml, mode: 'mapped', prefix, mediaToUrl, org, site,
    });
    assert.equal(plan.status, 'restore');
    const after = applyRestore(targetHtml, plan.replacements);
    assert.deepEqual(verifyRestore(targetHtml, after, plan.replacements), []);
    assert.equal(after, `<main><img src="${dam('e.jpg')}"><img src="./media_1ff.png"><img src="https://x.example/y.png"></main>`);
  });

  it('detects any change outside the planned spans', () => {
    const target = migrate(source);
    const { plan, after } = restore(source, target);
    assert.deepEqual(verifyRestore(target, after.replace('alt="A"', 'alt="B"'), plan.replacements),
      ['document differs outside the planned image URLs']);
    assert.ok(verifyRestore(target, target, plan.replacements).includes('image URLs differ from the plan'));
  });
});
