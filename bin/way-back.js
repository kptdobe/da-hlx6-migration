#!/usr/bin/env node
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readDaSession } from '../src/auth.js';
import { createClient } from '../src/storage.js';
import { paceTransport } from '../src/way-back-storage.js';
import { exportWayBack, restoreWayBack } from '../src/way-back.js';

const USAGE = `Usage:
  node bin/way-back.js export <org/source> <org/target> --since <ISO time> --out <new directory>
    [--path <file> ...] [--s3 [--rate <1–5>]|--snapshot <dump directory>] [--map <json>] [--image-report <json>]
    [--media-base <https origin>] [--prefix <DA folder>]
  node bin/way-back.js restore <org/target> <export directory> [-x --legacy-ready] [--create] [--delete]

Export only reads. Restore is a dry run without -x. Neither command previews or publishes.`;

const [command, ...args] = process.argv.slice(2);
const printing = (row) => console.log(`${row.status || row.change} ${row.targetPath}${row.reason ? `: ${row.reason}` : ''}${row.warning ? `: ${row.warning}` : ''}`);
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

async function token() {
  const session = await readDaSession({ token: '' });
  if (!session || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now() + 60_000)) {
    throw new Error('A current DA session is required in ~/.aem/da-token.json. This command does not refresh it.');
  }
  return session.token;
}

try {
  if (!command || ['-h', '--help'].includes(command) || args.includes('--help')) {
    console.log(USAGE);
  } else if (command === 'export') {
    const { values, positionals: [source, target, ...rest] } = parseArgs({
      args, allowPositionals: true, options: {
        since: { type: 'string' }, out: { type: 'string', short: 'o' }, path: { type: 'string', multiple: true },
        snapshot: { type: 'string' }, map: { type: 'string' }, 'image-report': { type: 'string' },
        'media-base': { type: 'string' }, prefix: { type: 'string' },
        s3: { type: 'boolean' }, rate: { type: 'string' },
      },
    });
    if (!source || !target || rest.length || !values.out || !values.since) throw new Error(USAGE);
    if (values.s3 && values.snapshot) throw new Error('Choose either --s3 or --snapshot');
    const rate = Number(values.rate ?? 5);
    if ((values.rate && !values.s3) || !Number.isInteger(rate) || rate < 1 || rate > 5) {
      throw new Error('--rate requires --s3 and a whole number from 1 to 5');
    }
    const storage = values.s3 ? createClient('hlx6', { maxAttempts: 1 }) : null;
    if (storage) paceTransport(storage.config.requestHandler, 1000 / rate);
    const started = performance.now();
    try {
      const manifest = await exportWayBack({
        dir: values.out, source, target, since: values.since, files: values.path,
        snapshot: values.snapshot, prefix: values.prefix, mediaBase: values['media-base'], storage,
        ...(storage && { intervalMs: 0 }),
        onStorageProgress({ completed, total }) {
          if (!completed || completed === total || completed % 100 === 0) console.log(`Source storage reads: ${completed}/${total}`);
        },
        pathMap: values.map ? await readJson(values.map) : {},
        imageMappings: values['image-report'] ? (await readJson(values['image-report'])).imageMappings : [],
        token: storage || values.snapshot ? undefined : await token(), log: printing,
      });
      console.log(`Exported ${manifest.documents.length} records in ${((performance.now() - started) / 1000).toFixed(1)} s to ${values.out}`);
      if (manifest.uncheckedFolders.length) {
        console.warn(`Folders not checked: ${manifest.uncheckedFolders.length}. Review them or re-export with --s3.`);
        for (const { path, status, reason } of manifest.uncheckedFolders) console.warn(`  ${path}: HTTP ${status}, ${reason}`);
      }
    } finally {
      storage?.destroy();
    }
  } else if (command === 'restore') {
    const { values, positionals: [target, dir, ...rest] } = parseArgs({
      args, allowPositionals: true, options: {
        execute: { type: 'boolean', short: 'x' }, 'legacy-ready': { type: 'boolean' },
        create: { type: 'boolean' }, delete: { type: 'boolean' },
      },
    });
    if (!target || !dir || rest.length) throw new Error(USAGE);
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort(new Error('Interrupted; rerun the same restore command to continue')));
    const outcomes = await restoreWayBack({
      dir, target, execute: values.execute, legacyReady: values['legacy-ready'], creates: values.create, deletes: values.delete,
      signal: stop.signal, token: await token(), log: printing,
    });
    const counts = {};
    outcomes.forEach(({ status }) => { counts[status] = (counts[status] || 0) + 1; });
    console.log(`${values.execute ? 'Restore' : 'Dry run'}: ${JSON.stringify(counts)}`);
    if (counts.conflict || counts.refused) process.exitCode = 2;
  } else {
    throw new Error(USAGE);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
