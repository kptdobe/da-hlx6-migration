import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMigrationLog } from '../src/migration-log.js';

function setup(context, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-log-'));
  const log = createMigrationLog(path.join(directory, 'report.json'), { now: () => 0, ...options });
  context.after(() => {
    log.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return log;
}

it('writes live-readable records and rotates at the exact UTF-8 byte limit without losing events', (context) => {
  const event = { type: 'progress', key: 'caf\u00e9\npage', status: 'written' };
  const record = { ...event, timestamp: new Date(0).toISOString(), sequence: 1 };
  const recordBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
  const log = setup(context, { maxFileBytes: recordBytes * 2 });
  log.write(event);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(log.directory, 'current.jsonl'), 'utf8')), record);
  log.write(event);
  assert.deepEqual(fs.readdirSync(log.directory), ['current.jsonl']);
  log.write(event);
  log.close();
  const parts = fs.readdirSync(log.directory).sort();
  assert.deepEqual(parts, ['000001.jsonl', 'current.jsonl']);
  const records = parts.flatMap((part) => {
    const file = path.join(log.directory, part);
    const stats = fs.statSync(file);
    assert.ok(stats.size <= recordBytes * 2);
    assert.equal(stats.mode & 0o777, 0o600);
    return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  });
  assert.equal(fs.statSync(path.join(log.directory, parts[0])).size, recordBytes * 2);
  assert.equal(fs.statSync(log.directory).mode & 0o777, 0o700);
  assert.deepEqual(records.map(({ sequence }) => sequence), [1, 2, 3]);
  assert.ok(records.every(({ key }) => key === event.key));
});

it('keeps an oversized record intact in its own part', (context) => {
  const log = setup(context, { maxFileBytes: 200 });
  const message = 'x'.repeat(400);
  log.write({ type: 'message', message });
  log.write({ type: 'message', message: 'next' });
  const archived = JSON.parse(fs.readFileSync(path.join(log.directory, '000001.jsonl'), 'utf8'));
  const current = JSON.parse(fs.readFileSync(path.join(log.directory, 'current.jsonl'), 'utf8'));
  assert.equal(archived.message, message);
  assert.equal(current.message, 'next');
  assert.equal(current.sequence, archived.sequence + 1);
  assert.ok(fs.statSync(path.join(log.directory, 'current.jsonl')).size <= 200);
});

it('surfaces disk failures with their original cause instead of dropping records', (context) => {
  const log = setup(context);
  const failure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  context.mock.method(fs, 'writeFileSync', () => { throw failure; });
  assert.throws(() => log.write({ type: 'message', message: 'entry' }), (error) => {
    assert.equal(error.cause, failure);
    assert.ok(error.message.includes(log.directory));
    assert.match(error.message, /Cannot write migration log.*ENOSPC/);
    return true;
  });
});
