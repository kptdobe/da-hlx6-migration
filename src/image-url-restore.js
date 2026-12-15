import { parse, serialize } from 'parse5';

/**
 * Restores original image URLs that the migration replaced with media bus references.
 * Changes only the exact `src`/`srcset` URL spans; every other byte is preserved.
 */

function srcsetCandidates(value) {
  // Same grammar as the migration's srcset parser, with offsets.
  const candidates = [];
  let position = 0;
  while (position < value.length) {
    while (position < value.length && /[\s,]/.test(value[position])) position += 1;
    if (position >= value.length) break;
    const start = position;
    while (position < value.length && !/\s/.test(value[position])) position += 1;
    let end = position;
    while (end > start && value[end - 1] === ',') end -= 1;
    const trailingCommas = position - end;
    if (end > start) candidates.push({ url: value.slice(start, end), start, end });
    if (!trailingCommas) {
      while (position < value.length && value[position] !== ',') position += 1;
    }
    while (position < value.length && value[position] === ',') position += 1;
  }
  return candidates;
}

const RAW_ATTR = /^([^\s=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]*))$/;

function visitImages(document, callback) {
  const visit = (node) => {
    if (node.tagName === 'img' || node.tagName === 'source') callback(node);
    (node.childNodes || []).forEach(visit);
    if (node.content) visit(node.content);
  };
  visit(document);
}

/**
 * Lists `img`/`source` URLs in document order, with duplicates, as the migration saw them.
 * Each token has `start`/`end` offsets of its raw text when it can be replaced in place
 * (the raw attribute text equals the decoded value, i.e. it contains no character references).
 * @param {string} html
 * @returns {{url:string, attr:string, quote?:string, start?:number, end?:number}[]}
 */
export function imageTokens(html) {
  const tokens = [];
  visitImages(parse(html, { sourceCodeLocationInfo: true }), (node) => {
    for (const { name, value } of node.attrs || []) {
      if (name !== 'src' && name !== 'srcset') continue;
      const location = node.sourceCodeLocation?.attrs?.[name];
      const match = location && html.slice(location.startOffset, location.endOffset).match(RAW_ATTR);
      const parts = name === 'src' ? [{ url: value }] : srcsetCandidates(value);
      let spans;
      if (match) {
        const quote = match[3] !== undefined ? '"' : (match[4] !== undefined ? "'" : '');
        const text = match[3] ?? match[4] ?? match[5];
        const offset = location.startOffset + match[1].length + match[2].length + quote.length;
        // Raw spans may contain character references (e.g. &amp;); delimiters never do.
        const raw = name === 'src' ? [{ start: 0, end: text.length }] : srcsetCandidates(text);
        if (raw.length === parts.length) spans = raw.map(({ start, end }) => ({ quote, start: offset + start, end: offset + end }));
      }
      parts.forEach((part, position) => {
        tokens.push({ url: part.url, attr: name, ...spans?.[position] });
      });
    }
  });
  return tokens;
}

/**
 * Returns the media file name for a reference to the site's own media bus, or undefined.
 * Accepts `./media_x.ext`, `/media_x.ext` and `https://main--{site}--{org}.aem.page|live/media_x.ext`.
 * An HLX6 dimension fragment is allowed; other queries or fragments are not considered.
 */
export function mediaName(url, { org, site }) {
  // HLX6 adds a dimension fragment to media it interns on save, e.g. `#width=768&height=398`.
  const match = url.match(/^(?:\.\/|\/|https:\/\/([^/]+)\/)(media_[0-9a-f]+\.[a-z0-9]+)(?:#width=\d+&height=\d+)?$/i);
  if (!match) return undefined;
  if (match[1] && !new RegExp(`^main--${site}--${org}\\.aem\\.(page|live)$`, 'i').test(match[1])) return undefined;
  return match[2];
}

function encodeForAttribute(url, { quote, attr }) {
  if (/\s/.test(url)) throw new Error('URL contains whitespace');
  if (attr === 'srcset' && (url.startsWith(',') || url.endsWith(','))) throw new Error('URL would change srcset parsing');
  if (!quote && /["'=<>`&]/.test(url)) throw new Error('URL cannot be written into an unquoted attribute');
  let encoded = url.replaceAll('&', '&amp;');
  if (quote === '"') encoded = encoded.replaceAll('"', '&quot;');
  if (quote === "'") encoded = encoded.replaceAll("'", '&#39;');
  return encoded;
}

/**
 * Plans the restore of one stored HTML object.
 * @param {object} options
 * @param {string} options.sourceHtml Pre-migration DA body.
 * @param {string} options.targetHtml Current HLX6 body.
 * @param {'positional'|'local'|'mapped'} options.mode `positional` for objects unchanged since
 *   the migration (image n in the source is image n in the target); `local` for edited objects
 *   (a media reference is restored only if exactly one prefixed URL of this object's own
 *   source maps to it); `mapped` for references resolved from site-wide evidence.
 * @param {string} options.prefix Only original URLs starting with this prefix are restored.
 * @param {Map<string,string>} [options.damToMedia] Original URL -> media file name.
 * @param {Map<string,string>} [options.mediaToUrl] Media base name -> original URL (`mapped`).
 * @param {string} options.org
 * @param {string} options.site
 * @returns {{status:'no-change'|'restore'|'review', replacements:object[], issues:object[], skipped:object[]}}
 */
export function planRestore({
  sourceHtml = '', targetHtml, mode, prefix, damToMedia = new Map(), mediaToUrl = new Map(), org, site,
}) {
  const source = imageTokens(sourceHtml);
  const target = imageTokens(targetHtml);
  const replacements = [];
  const issues = [];
  const skipped = [];
  const add = (index, to) => {
    const token = target[index];
    if (token.start === undefined) {
      issues.push({ index, url: token.url, reason: 'reference has no source location' });
      return;
    }
    try {
      replacements.push({
        index, attr: token.attr, start: token.start, end: token.end, from: token.url,
        rawFrom: targetHtml.slice(token.start, token.end), to,
        raw: encodeForAttribute(to, token),
      });
    } catch (error) {
      issues.push({ index, url: token.url, to, reason: error.message });
    }
  };

  if (mode === 'positional') {
    if (source.length !== target.length) {
      issues.push({ reason: `image count differs (source ${source.length}, target ${target.length})` });
    } else {
      source.forEach(({ url }, index) => {
        if (!url.startsWith(prefix) || target[index].url === url) return;
        const media = mediaName(target[index].url, { org, site });
        if (!media) {
          issues.push({ index, url: target[index].url, expected: url, reason: 'target reference is not a site media reference' });
        } else if (damToMedia.has(url) && damToMedia.get(url) !== media) {
          issues.push({ index, url: target[index].url, expected: url, reason: `media differs from mapping (${damToMedia.get(url)})` });
        } else {
          add(index, url);
        }
      });
    }
  } else if (mode === 'local') {
    const candidates = new Map();
    source.forEach(({ url }) => {
      const media = url.startsWith(prefix) && damToMedia.get(url);
      if (!media) return;
      if (!candidates.has(media)) candidates.set(media, new Set());
      candidates.get(media).add(url);
    });
    target.forEach(({ url }, index) => {
      const media = mediaName(url, { org, site });
      if (!media) {
        if (/media_[0-9a-f]+/i.test(url) && candidates.size) skipped.push({ index, url, reason: 'media reference with query, fragment or other host' });
        return;
      }
      const urls = candidates.get(media);
      if (!urls) {
        skipped.push({ index, url, reason: 'not from a prefixed image of this object\'s source' });
      } else if (urls.size > 1) {
        issues.push({ index, url, candidates: [...urls], reason: 'several source URLs share this media file' });
      } else {
        add(index, [...urls][0]);
      }
    });
  } else if (mode === 'mapped') {
    // Second pass: media references with independent evidence (media bus `src` or a unique hash
    // match), regardless of source position. `mediaToUrl` keys are media base names (no extension).
    target.forEach(({ url }, index) => {
      const media = mediaName(url, { org, site });
      const resolved = media && mediaToUrl.get(media.replace(/\.[^.]+$/, ''));
      if (resolved?.startsWith(prefix)) add(index, resolved);
    });
  } else {
    throw new Error(`Unknown restore mode: ${mode}`);
  }
  let status = 'no-change';
  if (issues.length) status = 'review';
  else if (replacements.length) status = 'restore';
  return { status, replacements, issues, skipped };
}

/**
 * Applies planned replacements to the exact URL spans.
 * @param {string} html
 * @param {object[]} replacements From planRestore().
 * @returns {string}
 */
export function applyRestore(html, replacements) {
  let result = html;
  [...replacements].sort((a, b) => b.start - a.start).forEach(({
    start, end, rawFrom, raw,
  }) => {
    if (result.slice(start, end) !== rawFrom) throw new Error(`Unexpected text at ${start}: ${result.slice(start, end)}`);
    result = result.slice(0, start) + raw + result.slice(end);
  });
  return result;
}

/**
 * Independently checks a restored body: decoded image URLs equal the expected ones, and the
 * documents are otherwise identical once those image attributes are set to the same values.
 * @returns {string[]} Problems; empty when the restore is exactly as planned.
 */
export function verifyRestore(before, after, replacements) {
  const problems = [];
  const expected = imageTokens(before).map(({ url }) => url);
  replacements.forEach(({ index, to }) => { expected[index] = to; });
  const actual = imageTokens(after).map(({ url }) => url);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) problems.push('image URLs differ from the plan');

  const byIndex = new Map(replacements.map((item) => [item.index, item.to]));
  const document = parse(before);
  let index = 0;
  visitImages(document, (node) => {
    node.attrs = (node.attrs || []).map((attribute) => {
      if (attribute.name === 'src') {
        const value = byIndex.get(index) ?? attribute.value;
        index += 1;
        return { ...attribute, value };
      }
      if (attribute.name === 'srcset') {
        const candidates = srcsetCandidates(attribute.value);
        let value = attribute.value;
        [...candidates.map((candidate, offset) => ({ ...candidate, to: byIndex.get(index + offset) }))]
          .reverse()
          .forEach(({ start, end, to }) => {
            if (to !== undefined) value = value.slice(0, start) + to + value.slice(end);
          });
        index += candidates.length;
        return { ...attribute, value };
      }
      return attribute;
    });
  });
  if (serialize(document) !== serialize(parse(after))) problems.push('document differs outside the planned image URLs');
  return problems;
}
