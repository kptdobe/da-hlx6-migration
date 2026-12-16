import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createProgress, formatMigrationSummary, formatPostMigrationSteps } from '../src/progress.js';
import { calibrationSample, estimateExecution, fitModel } from '../src/time-estimate.js';

it('formats the final execution summary with exact write counts and a local snapshot path', () => {
  const statuses = Array.from({ length: 29 }, (_, index) => ({ key: `file-${index}`, status: index < 27 ? 'overwrite' : 'planned' }));
  const summary = formatMigrationSummary({
    dryRun: false, startedAt: '2026-10-12T00:00:00.000Z', finishedAt: '2026-10-12T00:00:15.000Z',
    statuses, results: statuses.map(({ key }) => ({ key, status: 'written' })),
    uploadedImageUrls: Array.from({ length: 11 }, (_, index) => `image-${index}`),
    reusedImageUrls: ['existing-a', 'existing-b', 'alias'],
    imageErrors: [], projectConfig: { status: 'exists' }, warnings: [], blockers: [],
    sourceObjects: 39, sourceSnapshotComplete: true, sourceDump: '/repo/tmp/xwz',
    activityLog: { directory: '/repo/analysis/run.json.logs' }, target: 'acme/web',
  }, '/repo');
  assert.equal(summary, [
    'Migration succeeded in **15 seconds**.', '',
    '- **29 objects written:** 27 overwritten, 2 newly created.',
    '- **3 images reused**, **11 images uploaded**, no image errors.',
    '- Project config already matched; no warnings or blockers.',
    '- Activity logs (JSONL): `./analysis/run.json.logs`.',
    '- All **39 source objects** retained locally: `./tmp/xwz`.',
    '', formatPostMigrationSteps('acme/web'),
  ].join('\n'));
  assert.match(summary, /https:\/\/api\.aem\.live\/acme\/sites\/web\/config\.json/);
  assert.match(summary, /key: `acme\/web`/);
});

it('formats blocked and partial execution without claiming success', () => {
  const summary = formatMigrationSummary({
    dryRun: false, startedAt: '2026-10-12T00:00:00.000Z', finishedAt: '2026-10-12T00:00:03.000Z',
    statuses: [{ key: 'existing', status: 'overwrite' }], results: [{ key: 'existing', status: 'written' }],
    uploadedImageUrls: ['image'], imageErrors: [{ url: 'failed' }],
    projectConfig: { status: 'planned' }, warnings: [{ count: 1 }], blockers: ['Storage unavailable'],
    sourceSnapshotComplete: false, sourceDump: '/repo/tmp/partial', target: 'acme/web',
  }, '/repo');
  assert.match(summary, /Migration blocked after \*\*3 seconds\*\*/);
  assert.match(summary, /1 object written/);
  assert.match(summary, /1 image uploaded/);
  assert.match(summary, /original URLs retained/);
  assert.match(summary, /Storage unavailable/);
  assert.match(summary, /Partial source snapshot.*\.\/tmp\/partial/);
  assert.doesNotMatch(summary, /Migration succeeded/);
  assert.doesNotMatch(summary, /Post-migration steps/);
});

it('distinguishes image URL fallbacks and planned versus applied content/config rewrites', () => {
  const report = {
    imageErrors: [{ action: 'kept-original-url' }, { action: 'rewritten-to-source-api' }],
    urlRewrites: [{}], projectConfig: { status: 'written', urlRewrites: [{}] },
  };
  const summary = formatMigrationSummary(report);
  assert.match(summary, /1 original URLs retained; 1 DA URLs rewritten/);
  assert.match(summary, /2 DA URL rewrites.*applied/);
  const dryRun = formatMigrationSummary({ ...report, dryRun: true });
  assert.match(dryRun, /2 DA URL rewrites.*planned/);
  assert.doesNotMatch(dryRun, /DA URL rewrites.*applied/);
});

it('formats listing-only dry-run results without claiming writes or uploads', () => {
  const summary = formatMigrationSummary({
    dryRun: true, validation: 'inventory',
    startedAt: '2026-10-12T00:00:00.000Z', finishedAt: '2026-10-12T00:00:02.000Z',
    sourceObjects: 10, sourceBytes: 1234, targetObjects: 0, targetBytes: 0,
    warnings: [], blockers: [],
  });
  assert.match(summary, /Dry-run completed in \*\*2 seconds\*\*/);
  assert.match(summary, /10 source objects.*1,234 stored bytes/);
  assert.match(summary, /0 target objects/);
  assert.match(summary, /No content writes or image uploads/);
  assert.doesNotMatch(summary, /Migration succeeded|objects written/);
});

it('prints the execution time estimate after a dry run and estimate vs actual after execution', () => {
  const model = {
    calibratedAt: '2026-12-16', samples: 5, baseSeconds: 60, perObjectSeconds: 0.01, perUploadedImageSeconds: 1, perReusedImageSeconds: 0.1,
  };
  const timeEstimate = estimateExecution({ objects: 2000, images: 600 }, model);
  assert.deepEqual([timeEstimate.lowSeconds, timeEstimate.highSeconds], [140, 680]);
  const base = {
    validation: 'full', startedAt: '2026-10-12T00:00:00.000Z', finishedAt: '2026-10-12T00:05:00.000Z',
    objects: 2000, warnings: [], blockers: [], timeEstimate,
  };
  assert.match(formatMigrationSummary({ ...base, dryRun: true }), /Estimated execution time: \*\*2 min–11 min\*\* \(2,000 objects, 600 image candidates; model from 5 runs\)/);
  assert.match(formatMigrationSummary({ ...base, dryRun: false, results: [] }), /Execution time: \*\*5 min\*\* actual vs \*\*2 min–11 min\*\* estimated/);
  const inventory = formatMigrationSummary({
    ...base, dryRun: true, validation: 'inventory', timeEstimate: estimateExecution({ objects: 2000 }, model),
  });
  assert.match(inventory, /Estimated execution time: \*\*~80 s\*\* \(2,000 objects, images not counted \(inventory only\)/);
});

it('refits the time model from execution reports, ignoring dry runs and blocked runs', () => {
  const truth = { baseSeconds: 50, perObjectSeconds: 0.02, perUploadedImageSeconds: 0.5, perReusedImageSeconds: 0.1 };
  const reports = [[100, 0, 0], [1000, 10, 50], [5000, 200, 20], [20000, 30, 900], [400, 80, 5]].map(([objects, uploaded, reused]) => ({
    dryRun: false, blockers: [], startedAt: '2026-10-12T00:00:00.000Z',
    finishedAt: new Date(Date.parse('2026-10-12T00:00:00.000Z') + 1000 * (truth.baseSeconds + truth.perObjectSeconds * objects
      + truth.perUploadedImageSeconds * uploaded + truth.perReusedImageSeconds * reused)).toISOString(),
    sourceObjects: objects, uploadedImageUrls: Array(uploaded).fill('u'), reusedImageUrls: Array(reused).fill('r'),
  }));
  reports.push({ ...reports[0], dryRun: true }, { ...reports[1], blockers: ['x'] });
  const samples = reports.map(calibrationSample).filter(Boolean);
  assert.equal(samples.length, 5);
  const fitted = fitModel(samples);
  Object.entries(truth).forEach(([name, value]) => assert.ok(Math.abs(fitted[name] - value) < 1e-3 * Math.max(1, value), name));
  assert.equal(fitted.samples, 5);
});

it('prints scope summaries, throttles item output, and always prints completion', () => {
  const lines = [];
  let time = 0;
  const progress = createProgress({ output: (line) => lines.push(line), now: () => time });
  try {
    progress.summary('DRY RUN', { org: 'source-org', repo: 'source' }, {
      org: 'target-org', repo: 'target', contentBusId: 'bus-id',
    });
    assert.match(lines[1], /Source: org=source-org; repo=source; contentBusId=unknown/);
    assert.match(lines[2], /Target: org=target-org; repo=target; contentBusId=bus-id/);
    progress.onProgress({ phase: 'Downloading', completed: 0, total: 100 });
    progress.onProgress({ phase: 'Downloading', completed: 1, total: 100 });
    assert.equal(lines.length, 4);
    time = 5000;
    progress.onProgress({ phase: 'Downloading', completed: 50, total: 100, bytes: 123, key: 'org/site/doc' });
    assert.match(lines.at(-1), /Downloading: 50\/100; 123 bytes; org\/site\/doc/);
    progress.onProgress({ phase: 'Downloading', completed: 100, total: 100 });
    assert.match(lines.at(-1), /Downloading: 100\/100/);
  } finally {
    progress.close();
  }
});

it('prints heartbeats for pending operations and stops them on close', (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
  const lines = [];
  const progress = createProgress({ output: (line) => lines.push(line) });
  progress.log('Reading target config');
  context.mock.timers.tick(15000);
  assert.match(lines.at(-1), /Still working: Reading target config/);
  progress.close();
  const count = lines.length;
  context.mock.timers.tick(30000);
  assert.equal(lines.length, count);
});

it('records the active stage in idle UI heartbeats without overwriting UI progress', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
  const records = [];
  const progress = createProgress({
    onEvent: (event) => records.push(event),
    delegate: {
      log() { assert.fail('Heartbeat must not replace the UI operation counters'); },
      async run(label, operation) { return operation(); },
      close() {},
    },
  });
  let finish;
  const pending = progress.run('Reading configuration', () => new Promise((resolve) => { finish = resolve; }));
  try {
    context.mock.timers.tick(15000);
    assert.deepEqual(records.find(({ type }) => type === 'heartbeat'),
      { type: 'heartbeat', message: 'Reading configuration: starting' });
  } finally {
    finish();
    await pending;
    progress.close();
  }
});

it('logs every image failure with its reason even inside the progress throttle interval', () => {
  const lines = [];
  const progress = createProgress({ output: (line) => lines.push(line), now: () => 0 });
  try {
    for (const status of [404, 403]) {
      progress.onProgress({ phase: 'Image upload failed', key: `image-${status}`, error: `Image fetch failed (${status})` });
    }
    assert.equal(lines.length, 2);
    assert.match(lines[0], /image-404; error=Image fetch failed \(404\)/);
    assert.match(lines[1], /image-403; error=Image fetch failed \(403\)/);
  } finally { progress.close(); }
});

it('throttles interleaved progress from concurrent dump reads', () => {
  const lines = [];
  const progress = createProgress({ output: (line) => lines.push(line), now: () => 0 });
  try {
    for (let completed = 0; completed <= 10; completed += 1) {
      for (const phase of ['Source dump', 'Target dump']) {
        progress.onProgress({ phase, completed, total: 10 });
      }
    }
    assert.equal(lines.length, 4);
    assert.match(lines[2], /Source dump: 10\/10/);
    assert.match(lines[3], /Target dump: 10\/10/);
  } finally {
    progress.close();
  }
});

it('reports stage success and failures without swallowing errors', async () => {
  const lines = [];
  const progress = createProgress({ output: (line) => lines.push(line) });
  try {
    assert.equal(await progress.run('Plan', () => 42), 42);
    assert.match(lines[0], /Plan: starting/);
    assert.match(lines[1], /Plan: done/);
    const error = new Error('denied');
    await assert.rejects(progress.run('Read', () => { throw error; }), (result) => result === error);
    assert.match(lines.at(-1), /Read: FAILED \(denied\)/);
  } finally {
    progress.close();
  }
});

it('records all entries before console throttling without dumping unknown event fields', () => {
  const lines = [];
  const records = [];
  const progress = createProgress({
    output: (line) => lines.push(line), now: () => 0, onEvent: (event) => records.push(event),
  });
  try {
    for (let completed = 0; completed <= 10; completed += 1) {
      progress.onProgress({
        phase: 'Downloading', completed, total: 10, key: `file-${completed}`,
        headers: { authorization: 'private-token' }, body: 'private-body',
      });
    }
    assert.equal(lines.length, 2);
    assert.deepEqual(records.filter(({ type }) => type === 'progress').map(({ key }) => key),
      Array.from({ length: 11 }, (_, index) => `file-${index}`));
    assert.doesNotMatch(JSON.stringify(records), /private-token|private-body|authorization/);
  } finally { progress.close(); }
});

it('records stage failures and progress while preserving an injected UI progress delegate', async () => {
  const records = [];
  const calls = [];
  const delegate = {
    summary: (...args) => calls.push(['summary', ...args]),
    log: (...args) => calls.push(['log', ...args]),
    onProgress: (...args) => calls.push(['progress', ...args]),
    async run(label, operation) { calls.push(['run', label]); return operation(); },
    close: () => calls.push(['close']),
  };
  const progress = createProgress({ delegate, onEvent: (event) => records.push(event) });
  const event = { phase: 'Downloading', completed: 1, total: 2, key: 'source/page.html' };
  const failure = new Error('Storage unavailable');
  try {
    progress.summary('DRY RUN', { org: 'source' }, { org: 'target' });
    progress.log('Entry');
    progress.onProgress(event);
    await assert.rejects(progress.run('Download', () => { throw failure; }), (error) => error === failure);
    assert.deepEqual(calls, [
      ['summary', 'DRY RUN', { org: 'source' }, { org: 'target' }],
      ['log', 'Entry'], ['progress', event], ['run', 'Download'],
    ]);
    assert.deepEqual(records.filter(({ type }) => type === 'stage').map(({ status }) => status), ['started', 'failed']);
    const error = records.find(({ status }) => status === 'failed');
    assert.equal(error.error, failure.message);
    assert.equal(error.stack, failure.stack);
  } finally { progress.close(); }
  assert.deepEqual(calls.at(-1), ['close']);
});

it('reports a completed cutover instead of manual steps, and a failed one with the re-run command', () => {
  const base = {
    dryRun: false, startedAt: '2026-10-12T00:00:00.000Z', finishedAt: '2026-10-12T00:00:01.000Z',
    target: 'acme/web', targetContentBusId: 'b'.repeat(59), warnings: [],
  };
  const completed = formatMigrationSummary({
    ...base, blockers: [], cutover: {
      status: 'completed', config: { contentBusId: 'b'.repeat(59) }, siteBackend: { key: 'acme/web' },
    },
  });
  assert.match(completed, /Cutover completed.*sourcebus.*fixedContentBusId: true.*`acme\/web` set to `hlx6`/);
  assert.doesNotMatch(completed, /Post-migration steps/);
  const failed = formatMigrationSummary({ ...base, blockers: ['403'], cutover: { status: 'failed' } });
  assert.match(failed, new RegExp(`node bin/cutover.js acme/web -x --content-bus-id ${'b'.repeat(59)}`));
  assert.match(failed, /Post-migration steps/);
  const skipped = formatMigrationSummary({ ...base, blockers: [], cutover: { status: 'skipped' } });
  assert.match(skipped, /Post-migration steps/);
  assert.doesNotMatch(skipped, /Automatic cutover failed/);
  const crossSite = formatMigrationSummary({
    ...base, source: 'acme/old', blockers: [], cutover: { status: 'skipped', reason: 'source-differs-from-target' },
  });
  assert.match(crossSite, /No cutover:.*`acme\/old` differs from target `acme\/web`/);
  assert.doesNotMatch(crossSite, /Post-migration steps|bin\/cutover\.js/);
});
