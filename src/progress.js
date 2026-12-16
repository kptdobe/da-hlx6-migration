import path from 'node:path';
import { formatDuration, formatEstimate } from './time-estimate.js';

/**
 * Summarizes completed writes, planned/applied URL changes, image errors and retained snapshots.
 * @param {object} report Migration report.
 * @param {string} cwd Base directory for displaying local snapshot paths.
 * @returns {string} User-facing Markdown summary.
 */
export function formatMigrationSummary(report, cwd = process.cwd()) {
  const plural = (count, singular, multiple = `${singular}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? singular : multiple}`;
  const elapsed = Math.max(0, Math.round((Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000) || 0);
  const blockers = report.blockers || [];
  const warnings = (report.warnings || []).filter(({ count }) => count > 0);
  const location = (directory) => {
    const relative = path.relative(cwd, directory);
    return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      ? `./${relative.split(path.sep).join('/')}` : directory;
  };
  const label = report.dryRun ? 'Dry-run' : 'Migration';
  const outcome = blockers.length ? 'blocked after' : report.dryRun ? 'completed in' : 'succeeded in';
  const lines = [`${label} ${outcome} **${plural(elapsed, 'second')}**.`, ''];
  if (report.dryRun) {
    if (report.validation === 'inventory') {
      lines.push(`- **${plural(report.sourceObjects || 0, 'source object')}** (${(report.sourceBytes || 0).toLocaleString('en-US')} stored bytes).`);
      lines.push(`- **${plural(report.targetObjects || 0, 'target object')}** (${(report.targetBytes || 0).toLocaleString('en-US')} stored bytes).`);
    } else {
      lines.push(`- **${plural(report.objects || report.plannedObjects?.length || 0, 'object')} planned**.`);
    }
    lines.push('- No content writes or image uploads.');
  } else {
    const written = (report.results || []).filter(({ status }) => status === 'written');
    const statuses = new Map((report.statuses || []).map(({ key, status }) => [key, status]));
    const overwritten = written.filter(({ key }) => statuses.get(key) === 'overwrite').length;
    const created = written.filter(({ key }) => statuses.get(key) === 'planned').length;
    const counts = overwritten + created === written.length
      ? ` ${overwritten.toLocaleString('en-US')} overwritten, ${created.toLocaleString('en-US')} newly created` : '';
    lines.push(`- **${plural(written.length, 'object')} written${counts ? ':' : ''}**${counts}.`);
    const uploaded = report.uploadedImageUrls?.length || 0;
    const reused = report.reusedImageUrls?.length || 0;
    const errors = report.imageErrors?.length || 0;
    const rewritten = (report.imageErrors || []).filter(({ action }) => action === 'rewritten-to-source-api').length;
    const retained = rewritten ? `${errors - rewritten} original URLs retained; ${rewritten} DA URLs rewritten` : 'original URLs retained';
    lines.push(`- **${plural(reused, 'image')} reused**, **${plural(uploaded, 'image')} uploaded**, ${errors ? `**${plural(errors, 'image error')}**; ${retained}` : 'no image errors'}.`);
  }
  if (report.keptObjects) {
    const kept = (report.statuses || []).filter(({ status }) => status === 'kept').length;
    lines.push(`- **${plural(kept, 'existing target object')} kept as-is**; ${plural(report.keptObjects - kept, 'DA history object')} for those paths skipped.`);
  }
  const configRewrites = report.projectConfig?.status === 'exists' ? 0 : (report.projectConfig?.urlRewrites?.length || 0);
  const urlRewrites = (report.urlRewrites?.length || 0) + configRewrites;
  if (urlRewrites) lines.push(`- **${plural(urlRewrites, 'DA URL rewrite')}**${report.dryRun || blockers.length ? ' planned' : ' applied'} in content and editor config.`);
  const config = {
    exists: 'Project config already matched', written: 'Project config written',
    planned: report.dryRun ? 'Project config change planned' : 'Project config not written',
    absent: 'No source project config to migrate',
  }[report.projectConfig?.status] || 'Project config not checked';
  const issues = warnings.length || blockers.length
    ? `${warnings.length ? `**${plural(warnings.length, 'warning category', 'warning categories')}**` : 'no warnings'}; ${blockers.length ? `**${plural(blockers.length, 'blocker')}**` : 'no blockers'}`
    : 'no warnings or blockers';
  lines.push(`- ${config}; ${issues}.`);
  if (report.timeEstimate) {
    const estimate = report.timeEstimate;
    const images = estimate.images === null ? 'images not counted (inventory only)' : plural(estimate.images, 'image candidate');
    const basis = `${plural(estimate.objects, 'object')}, ${images}; model from ${plural(estimate.model?.samples || 0, 'run')}`;
    lines.push(report.dryRun
      ? `- Estimated execution time: **${formatEstimate(estimate)}** (${basis}).`
      : `- Execution time: **${formatDuration(elapsed)}** actual vs **${formatEstimate(estimate)}** estimated (${basis}).`);
  }
  if (report.activityLog) lines.push(`- Activity logs (JSONL): \`${location(report.activityLog.directory)}\`.`);
  if (report.sourceDump) {
    const snapshot = report.sourceSnapshotComplete === false ? 'Partial source snapshot retained locally'
      : report.sourceSnapshotComplete && report.sourceObjects !== undefined
        ? `All **${plural(report.sourceObjects, 'source object')}** retained locally` : 'Source snapshot available locally';
    lines.push(`- ${snapshot}: \`${location(report.sourceDump)}\`.`);
  }
  blockers.forEach((error) => lines.push(`- Blocker: ${error}`));
  if (!report.dryRun && report.target) {
    const { cutover } = report;
    if (cutover?.status === 'completed') {
      lines.push('', `**Cutover completed:** content source switched to \`sourcebus\` with \`fixedContentBusId: true\` (contentBusId \`${cutover.config.contentBusId}\`); DA_SITE_BACKENDS \`${cutover.siteBackend.key}\` set to \`hlx6\`.`);
    } else if (cutover?.reason === 'source-differs-from-target') {
      lines.push('', `**No cutover:** source \`${report.source}\` differs from target \`${report.target}\`; cutover only applies when they are the same site.`);
    } else if (!blockers.length || cutover?.status === 'failed') {
      if (cutover?.status === 'failed') {
        const busId = report.targetContentBusId ? ` --content-bus-id ${report.targetContentBusId}` : '';
        lines.push('', `**Automatic cutover failed.** After fixing the cause, re-run it with \`node bin/cutover.js ${report.target} -x${busId}\`, or complete the steps manually.`);
      }
      lines.push('', formatPostMigrationSteps(report.target, report.externalImageUrlPrefixes));
    }
  }
  return lines.join('\n');
}

/**
 * Lists the manual cutover steps, used when automatic cutover is skipped or fails.
 * @param {string} target Target site as org/site.
 * @returns {string} User-facing Markdown instructions.
 */
export function formatPostMigrationSteps(target, imagePrefixes = []) {
  const [org, site] = target.split('/');
  return [
    '**Post-migration steps:**',
    `1. Get the site config: https://api.aem.live/${org}/sites/${site}/config.json`,
    '2. Update the site config `content`:',
    '   - `fixedContentBusId: true` (crucial to not lose existing preview / publish).',
    imagePrefixes.length
      ? `   - \`source\` must be \`{ "type": "sourcebus", "externalImageUrlPrefixes": ${JSON.stringify(imagePrefixes)} }\` (kept image prefixes, e.g. DAM; without them editor saves copy these images to the media bus).`
      : '   - `source` must only contain one entry: `"type": "sourcebus"`.',
    '3. Go to Cloudflare KV `DA_SITE_BACKENDS`: https://dash.cloudflare.com/852dfa4ae1b0d579df29be65b986c101/workers/kv/namespaces/90c6a793da054676b11134d647f0aeaf/metrics',
    `   - Search for key: \`${org}/${site}\`.`,
    '   - Change value from `"da"` to `"hlx6"`.',
  ].join('\n');
}

export function createProgress({
  output = console.log,
  now = Date.now,
  intervalMs = 15000,
  onEvent = () => {},
  delegate,
} = {}) {
  const started = now();
  let lastOutput = started;
  let current = 'Starting';
  const phases = new Set();
  const log = (message) => {
    current = message;
    lastOutput = now();
    onEvent({ type: 'message', message });
    if (delegate) delegate.log(message);
    else output(`[${new Date(now()).toISOString()} +${((now() - started) / 1000).toFixed(1)}s] ${message}`);
  };
  const timer = setInterval(() => {
    if (now() - lastOutput >= Math.min(5000, intervalMs)) {
      if (delegate) onEvent({ type: 'heartbeat', message: current });
      else log(`Still working: ${current.replace(/^Still working: /, '')}`);
    }
  }, intervalMs);
  timer.unref();
  return {
    log,
    summary(mode, source, target) {
      onEvent({ type: 'scope', mode, source, target });
      if (delegate) {
        delegate.summary(mode, source, target);
        return;
      }
      log(mode);
      for (const [label, value] of [['Source', source], ['Target', target]]) {
        if (!value) continue;
        log(`${label}: ${Object.entries({
          org: 'unknown (local dump or not resolved)',
          repo: 'unknown (local dump or not resolved)',
          contentBusId: 'unknown (not resolved; no additional config permissions required)',
          ...value,
        }).map(([key, item]) => `${key}=${item}`).join('; ')}`);
      }
    },
    onProgress(event) {
      const fields = [
        'phase', 'completed', 'total', 'key', 'sourceKey', 'kind', 'bytes', 'size',
        'status', 'error', 'stack', 'metadataStatus', 'reused', 'uploaded', 'failed',
        'shardsCompleted', 'shardsTotal', 'pages', 'imageUrls', 'rewrites',
      ];
      onEvent({ type: 'progress', ...Object.fromEntries(fields
        .filter((key) => event[key] !== undefined).map((key) => [key, event[key]])) });
      const { phase = event.status || 'Progress', completed, total, key, bytes } = event;
      current = `${phase}${completed === undefined ? '' : `: ${completed}${total === undefined ? '' : `/${total}`}`}`
        + `${bytes === undefined ? '' : `; ${bytes} bytes`}${key ? `; ${key}` : ''}`
        + `${event.status ? `; status=${event.status}` : ''}`
        + `${event.error ? `; error=${event.error}` : ''}`
        + `${event.reused === undefined ? '' : `; reused=${event.reused}; uploaded=${event.uploaded}; failed=${event.failed}`}`
        + `${event.shardsTotal === undefined ? '' : `; shards=${event.shardsCompleted}/${event.shardsTotal}; pages=${event.pages}`}`;
      if (delegate) {
        lastOutput = now();
        delegate.onProgress(event);
        return;
      }
      if (event.error || !phases.has(phase) || completed === 0 || (total !== undefined && completed === total)
        || now() - lastOutput >= 5000) log(current);
      phases.add(phase);
    },
    async run(label, operation) {
      const stageStarted = now();
      current = `${label}: starting`;
      lastOutput = stageStarted;
      onEvent({ type: 'stage', phase: label, status: 'started' });
      if (!delegate) log(`${label}: starting`);
      try {
        const result = await (delegate ? delegate.run(label, operation) : operation());
        onEvent({ type: 'stage', phase: label, status: 'completed', durationMs: now() - stageStarted });
        if (!delegate) log(`${label}: done`);
        return result;
      } catch (error) {
        onEvent({ type: 'stage', phase: label, status: 'failed', error: error.message, stack: error.stack, durationMs: now() - stageStarted });
        if (!delegate) log(`${label}: FAILED (${error.message})`);
        throw error;
      }
    },
    close() {
      clearInterval(timer);
      delegate?.close();
    },
  };
}
