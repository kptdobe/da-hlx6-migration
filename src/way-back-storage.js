import { setTimeout as delay } from 'node:timers/promises';
import { classifyHlx6 } from './classify.js';
import { BACKENDS, getObject, listAll } from './storage.js';
import { assertDocument, daPath } from './way-back-content.js';

const CURRENT = new Set(['doc', 'sheet', 'media']);
const BUCKET = BACKENDS.hlx6.bucket;
const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;

/** Share one start rate across listing and body reads; reject queued reads after the first error. */
export function paceReads({ intervalMs, now = () => performance.now(), sleep = delay, onError = () => {} }) {
  let gate = Promise.resolve();
  let next = 0;
  let failure;
  return async (operation) => {
    const slot = gate.then(async () => {
      if (failure) throw failure;
      const remaining = Math.ceil(next - now());
      if (remaining > 0) await sleep(remaining);
      if (failure) throw failure;
      next = now() + intervalMs;
      const request = Promise.resolve().then(operation).catch((error) => {
        if (!failure) {
          failure = error;
          onError(error);
        }
        throw failure;
      });
      return { request };
    });
    gate = slot.then(() => {}, () => {});
    return (await slot).request;
  };
}

/** Put the rate gate after SDK signing and credential refresh, before the HTTP handler. */
export function paceTransport(handler, intervalMs) {
  const pace = paceReads({ intervalMs });
  const handle = handler.handle.bind(handler);
  handler.handle = (request, options) => pace(async () => {
    const result = await handle(request, options);
    if (result.response.statusCode === 429) {
      result.response.body?.destroy?.();
      throw Object.assign(new Error('Storage rate limited'), { $metadata: { httpStatusCode: 429 } });
    }
    return result;
  });
  return handler;
}

async function readSelected(items, read) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]);
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(8, items.length) }, worker));
  const failed = workers.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

function guardDaDestinations(inventory, pathMap) {
  const aliases = new Map();
  const mapped = (file) => Object.hasOwn(pathMap, file) ? assertDocument(pathMap[file]) : file;
  function remember(name, original) {
    const target = daPath(name);
    if (!aliases.has(target)) aliases.set(target, new Set());
    aliases.get(target).add(original);
  }
  for (const { kind, file } of inventory.values()) {
    if (!CURRENT.has(kind)) continue;
    remember(mapped(file), file);
    if (!Object.hasOwn(pathMap, file) && PERCENT_ESCAPE.test(file)) {
      try {
        remember(assertDocument(decodeURIComponent(file)), file);
      } catch {
        // The raw name above is still reserved if it cannot be decoded as a DA file.
      }
    }
  }
  return (file) => {
    assertDocument(file);
    if (PERCENT_ESCAPE.test(file) && !Object.hasOwn(pathMap, file)) {
      throw new Error(`Source path ${file} contains a percent escape; supply its original DA name with --map`);
    }
    const conflict = [...(aliases.get(daPath(mapped(file))) || [])].find((name) => name !== file);
    if (conflict) throw new Error(`DA destination for ${file} aliases live source ${conflict}; supply separate paths with --map`);
  };
}

/** Export the final stored state, not the activity journal's possibly delayed view of it. */
export async function fromStorage({
  client, source, since, files, pathMap, onEntry, intervalMs = 200, onProgress = () => {},
}) {
  const stop = new AbortController();
  const pace = paceReads({ intervalMs, onError: (error) => stop.abort(error) });
  const read = { send: (command) => client.send(command, {
    abortSignal: AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]),
  }) };
  const reader = { send: (command) => pace(() => read.send(command)) };
  const prefix = `${source}/`;
  const inventory = new Map();
  for (const entry of await listAll(reader, BUCKET, prefix)) {
    if (!entry.key.startsWith(prefix)) throw new Error('Source storage listed an object outside the requested site');
    const file = entry.key.slice(source.length);
    if (inventory.has(file)) throw new Error(`Duplicate source key while listing ${file}`);
    inventory.set(file, { ...entry, file, ...classifyHlx6(file) });
  }
  if (!inventory.size) throw new Error('Empty source storage prefix; check the site and its inventory');
  const checkDestination = guardDaDestinations(inventory, pathMap);
  const selected = [];
  if (files.length) {
    for (const file of files) {
      assertDocument(file);
      const entry = inventory.get(file);
      if (!entry || !CURRENT.has(entry.kind)) throw new Error(`Source storage did not contain ${file}`);
      selected.push(entry);
    }
  } else {
    const second = Math.floor(since / 1000) * 1000;
    for (const entry of inventory.values()) {
      if (Date.parse(entry.lastModified) < second) continue;
      if (CURRENT.has(entry.kind) || (entry.kind === 'trash' && CURRENT.has(entry.trashedKind))) {
        selected.push(entry);
      }
    }
  }
  selected.filter(({ kind }) => kind !== 'trash').forEach(({ file }) => checkDestination(file));
  onProgress({ completed: 0, total: selected.length });
  let completed = 0;
  const changes = await readSelected(selected, ({ file, key, kind, etag, lastModified }) => pace(async () => {
    const stored = await getObject(read, BUCKET, key);
    if (!etag || stored.etag !== etag || stored.lastModified !== lastModified) {
      throw new Error(`Source changed while exporting ${file}; stop writers and list again`);
    }
    const next = { file, contentType: stored.contentType, body: stored.body, lastModified };
    onProgress({ completed: ++completed, total: selected.length });
    if (kind !== 'trash') return onEntry(next);
    const original = stored.metadata['doc-path'];
    if (!original) throw new Error(`Trash file has no original path: ${file}`);
    if (inventory.has(original)) return null;
    checkDestination(original);
    return onEntry({
      ...next, file: original, deleted: true, trashPath: file,
      ...(Date.parse(lastModified) < since && { refusal: 'Deletion is in the cutoff second; verify its order manually' }),
    });
  }));
  const latest = new Map();
  for (const change of changes.filter(Boolean)) {
    const previous = latest.get(change.path);
    if (!previous || change.lastModified > previous.lastModified) latest.set(change.path, change);
  }
  return [...latest.values()];
}
