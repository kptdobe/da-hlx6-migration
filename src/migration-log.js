import fs from 'node:fs';
import path from 'node:path';

export function createMigrationLog(reportPath, {
  maxFileBytes = 10 * 1024 * 1024,
  now = Date.now,
} = {}) {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new Error('Migration log file size must be a positive safe integer');
  }
  const directory = path.resolve(`${reportPath}.logs`);
  const currentFile = path.join(directory, 'current.jsonl');
  fs.mkdirSync(directory, { mode: 0o700 });
  let descriptor;
  let bytes = 0;
  let part = 0;
  let sequence = 0;
  let closed = false;
  const closeFile = () => {
    if (descriptor !== undefined) {
      const current = descriptor;
      descriptor = undefined;
      fs.closeSync(current);
    }
  };
  return {
    directory,
    maxFileBytes,
    write(event) {
      if (closed) throw new Error(`Migration log is closed: ${directory}`);
      try {
        const line = `${JSON.stringify({ ...event, timestamp: new Date(now()).toISOString(), sequence: sequence + 1 })}\n`;
        const length = Buffer.byteLength(line);
        if (bytes && bytes + length > maxFileBytes) {
          closeFile();
          part += 1;
          fs.renameSync(currentFile, path.join(directory, `${String(part).padStart(6, '0')}.jsonl`));
          bytes = 0;
        }
        descriptor ??= fs.openSync(currentFile, 'wx', 0o600);
        fs.writeFileSync(descriptor, line);
        bytes += length;
        sequence += 1;
      } catch (error) {
        throw new Error(`Cannot write migration log ${directory}: ${error.message}`, { cause: error });
      }
    },
    close() {
      closed = true;
      closeFile();
    },
  };
}
