import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { applyDevVars } from './storage.js';
import { createDaTokenProvider } from './auth.js';
import { createSiteBackends, runCutover } from './cutover.js';
import { createProgress } from './progress.js';

const SITE = /^[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62}$/;
const USAGE = `Usage: node bin/cutover.js [options] <target-org/target-site>

Cuts a migrated HLX6 site over; use it to re-run a cutover that failed or was skipped
(--no-cutover) at the end of bin/migrate.js -x. Dry-run by default (reads only).
Steps, in order, each skipped when already done:
  1. Site config content: fixedContentBusId=true, current contentBusId kept, source=sourcebus,
     keeping existing source.externalImageUrlPrefixes and adding --keep-image-prefix ones.
  2. DA_SITE_BACKENDS KV: <org>/<site> set to hlx6 (requires CLOUDFLARE_API_TOKEN).

Options:
  -x, --execute           apply the changes
      --content-bus-id    expected target content bus ID (default: the one currently configured;
                          use targetContentBusId from the migration report)
      --keep-image-prefix image URL prefix HLX6 keeps unchanged, e.g. a DAM (repeatable; use
                          hlx6ImageUrlPrefixes from the migration report)
  -e, --env-file          credentials/config file (default: .dev.vars)
  -h, --help`;

export async function cutoverCli(args, {
  tokenProvider = createDaTokenProvider(),
  fetchImpl = fetch,
  progress = createProgress(),
} = {}) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      execute: { type: 'boolean', short: 'x' },
      'content-bus-id': { type: 'string' },
      'keep-image-prefix': { type: 'string', multiple: true },
      'env-file': { type: 'string', short: 'e', default: '.dev.vars' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  try {
    if (values.help) {
      console.log(USAGE);
      return undefined;
    }
    if (positionals.length !== 1 || !SITE.test(positionals[0])) throw new Error('Expected target-org/target-site');
    const [org, site] = positionals[0].split('/');
    const execute = Boolean(values.execute);
    progress.log(`${execute ? 'EXECUTE' : 'DRY RUN; remote writes disabled'}; cutover target=${org}/${site}`);
    applyDevVars(await fs.readFile(values['env-file'], 'utf8'));
    const kv = createSiteBackends({ token: process.env.CLOUDFLARE_API_TOKEN, fetchImpl });
    const token = await progress.run('Obtaining DA auth token (not logged)', () => tokenProvider({ log: progress.log }));
    const state = await runCutover({
      org, site, token, kv, expectedContentBusId: values['content-bus-id'], execute, fetchImpl,
      externalImageUrlPrefixes: values['keep-image-prefix'] || [],
      run: progress.run, log: progress.log,
    });
    progress.log(execute ? `Cutover completed for ${org}/${site}` : 'Dry run complete; re-run with -x to apply');
    return state;
  } finally {
    progress.close();
  }
}
