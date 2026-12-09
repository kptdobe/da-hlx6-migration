const CHUNK_SIZE = 1 << 20;

function resolve(key, value) {
  return value && typeof value.toJSON === 'function' ? value.toJSON(key) : value;
}

function isOmitted(value) {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

// Yields the same text as JSON.stringify(value, null, indent) in pieces, so
// reports larger than the engine's maximum string length can still be written.
export function* stringifyJsonChunks(value, indent = 2) {
  const pad = ' '.repeat(indent);
  const seen = new Set();

  function* write(current, depth) {
    if (current === null || typeof current !== 'object'
      || current instanceof Number || current instanceof String || current instanceof Boolean) {
      yield JSON.stringify(current) ?? 'null';
      return;
    }
    if (seen.has(current)) throw new TypeError('Converting circular structure to JSON');
    seen.add(current);
    const inner = `\n${pad.repeat(depth + 1)}`;
    const outer = `\n${pad.repeat(depth)}`;
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        const item = resolve(String(index), current[index]);
        yield `${index ? ',' : '['}${inner}`;
        if (isOmitted(item)) yield 'null';
        else yield* write(item, depth + 1);
      }
      yield current.length ? `${outer}]` : '[]';
    } else {
      let first = true;
      for (const name of Object.keys(current)) {
        const item = resolve(name, current[name]);
        if (!isOmitted(item)) {
          yield `${first ? '{' : ','}${inner}${JSON.stringify(name)}: `;
          first = false;
          yield* write(item, depth + 1);
        }
      }
      yield first ? '{}' : `${outer}}`;
    }
    seen.delete(current);
  }

  const root = resolve('', value);
  if (!isOmitted(root)) yield* write(root, 0);
}

export async function writeJsonFile(fileHandle, value, indent = 2) {
  let buffer = '';
  for (const chunk of stringifyJsonChunks(value, indent)) {
    buffer += chunk;
    if (buffer.length >= CHUNK_SIZE) {
      await fileHandle.write(buffer);
      buffer = '';
    }
  }
  if (buffer) await fileHandle.write(buffer);
}
