import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringifyJsonChunks, writeJsonFile } from '../src/json-stream.js';

test('streams the same text as JSON.stringify with indentation', () => {
  const value = {
    empty: {}, list: [], nested: { a: [1, 'x', null, undefined, () => 1, { b: true }] },
    skipped: undefined, fn: () => 1, date: new Date(0), boxed: new String('s'), quote: 'a"\n',
  };
  assert.equal([...stringifyJsonChunks(value)].join(''), JSON.stringify(value, null, 2));
  assert.equal([...stringifyJsonChunks([])].join(''), '[]');
});

test('rejects circular structures', () => {
  const value = {};
  value.self = value;
  assert.throws(() => [...stringifyJsonChunks(value)], /circular/);
});

test('writes reports in bounded chunks', async () => {
  const writes = [];
  const value = { items: Array.from({ length: 50000 }, (_, i) => ({ key: `k${i}`.repeat(5) })) };
  await writeJsonFile({ write: async (chunk) => { writes.push(chunk); } }, value);
  assert.ok(writes.length > 1);
  assert.equal(writes.join(''), JSON.stringify(value, null, 2));
});
