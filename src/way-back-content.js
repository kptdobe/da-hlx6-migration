import { parse } from 'parse5';
import { parseSrcset } from './migration.js';

const RESERVED = new Set(['.da-versions', '.history', '.props', '.trash', '.versions']);
const MEDIA = /^(?:\.\/|\/)(media_[0-9a-f]{41}\.[a-z0-9]+)([?#].*)?$/i;
const SOURCE_URL = /https:\/\/api\.aem\.live\/[^\s"'<>\\]+/g;
const JSON_STRING = /"(?:[^"\\]|\\[\s\S])*"/g;

export function assertSite(site) {
  if (typeof site !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(site)) {
    throw new Error('Expected a lowercase org/site');
  }
  return site;
}

function parts(file) {
  if (typeof file !== 'string' || !file.startsWith('/')) throw new Error(`Expected an absolute source path: ${file}`);
  return file.slice(1).split('/');
}

export function assertDocument(file) {
  if (!/\.[a-z0-9]+$/i.test(file) || parts(file).some((part) => !part || /^\.{1,2}$/.test(part)
    || part.includes('\\') || [...part].some((char) => char < ' ' || char === '\u007f')
    || RESERVED.has(part.toLowerCase()))) {
    throw new Error(`Not a restorable file path: ${file}`);
  }
  return file;
}

export function encodePath(file) {
  return `/${parts(file).map(encodeURIComponent).join('/')}`;
}

export function daPath(file) {
  return encodePath(file).toLowerCase();
}

function rewriteMarkup(text, rewrite) {
  const doc = parse(text, { sourceCodeLocationInfo: true });
  const edits = [];
  const visit = (node) => {
    const locations = node.sourceCodeLocation?.attrs ?? {};
    for (const { name, value, prefix } of node.attrs ?? []) {
      const key = prefix ? `${prefix}:${name}` : name;
      const location = locations[key];
      if (!location || !['href', 'src', 'srcset'].includes(name)) continue;
      let next = value;
      if (name === 'srcset') {
        const candidates = parseSrcset(value);
        if (candidates.some(({ url }) => rewrite(url) !== url)) {
          next = candidates.map(({ url, descriptor }) => `${rewrite(url)}${descriptor ? ` ${descriptor}` : ''}`).join(', ');
        }
      } else {
        next = rewrite(value);
      }
      if (next !== value) {
        edits.push({ ...location, replacement: `${key}="${next.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"` });
      }
    }
    node.childNodes?.forEach(visit);
    if (node.content) visit(node.content);
  };
  visit(doc);
  edits.sort((a, b) => a.startOffset - b.startOffset);
  let last = 0;
  let output = '';
  for (const { startOffset, endOffset, replacement } of edits) {
    output += text.slice(last, startOffset) + replacement;
    last = endOffset;
  }
  return output + text.slice(last);
}

/** Reverse source and Media Bus URLs without reserializing the rest of the document. */
export function convertSource(body, contentType, {
  source, target, mediaBase, pathMap = {}, imageMappings = [], prefix: targetPrefix = '',
}) {
  const type = contentType.split(';')[0].toLowerCase();
  if (!['text/html', 'application/json', 'image/svg+xml'].includes(type)) return body;
  const [org, site] = assertSite(source).split('/');
  const prefix = `https://api.aem.live/${org}/sites/${site}/source`;
  const da = `https://content.da.live/${assertSite(target)}`;
  const media = mediaBase || `https://main--${site}--${org}.aem.page`;
  const original = new Map();
  for (const { mediaUrl, url } of imageMappings) {
    if (!targetPrefix && url.startsWith(`${da}/`)) {
      const name = new URL(mediaUrl).pathname.split('/').at(-1);
      original.set(name, !original.has(name) || original.get(name) === url ? url : null);
    }
  }
  const rewrite = (url) => {
    const match = MEDIA.exec(url);
    if (match) {
      const [, name, suffix = ''] = match;
      const known = original.get(name);
      if (!known || suffix.startsWith('?')) return `${media}/${name}${suffix}`;
      if (!suffix) return known;
      return `${known.split('#')[0]}${suffix}`;
    }
    if (!url.startsWith(`${prefix}/`)) return url;
    const path = new URL(url);
    const tail = path.pathname.slice(new URL(prefix).pathname.length);
    const decoded = tail.split('/').map(decodeURIComponent).join('/');
    const destination = Object.hasOwn(pathMap, decoded) ? daPath(assertDocument(pathMap[decoded])) : tail;
    const base = tail.endsWith('/') ? `https://admin.da.live/list/${target}` : da;
    return `${base}${targetPrefix}${destination}${path.search}${path.hash}`;
  };

  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  let output;
  if (type === 'application/json') {
    JSON.parse(text.replace(/^\uFEFF/, ''));
    output = text.replace(JSON_STRING, (token) => {
      const value = JSON.parse(token);
      const next = MEDIA.test(value) ? rewrite(value) : value.replace(SOURCE_URL, rewrite);
      return value === next ? token : JSON.stringify(next);
    });
  } else {
    output = rewriteMarkup(text, rewrite);
  }
  return output === text ? body : Buffer.from(output);
}
