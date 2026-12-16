import fs from 'node:fs';

export const MODEL_FILE = new URL('./time-estimate-model.json', import.meta.url);
const FEATURES = ['baseSeconds', 'perObjectSeconds', 'perUploadedImageSeconds', 'perReusedImageSeconds'];

export function loadModel(file = MODEL_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Estimates the wall-clock duration of `migrate.js --refresh-source -x` (including auth and cutover).
 * A dry run cannot tell which images the media bus already holds, so the range spans
 * "all reused" (low) to "all uploaded" (high).
 * @param {{objects: number, images?: number}} counts Source objects and image candidates.
 * @param {object} model Calibrated coefficients.
 * @returns {object} Estimate stored in the report as `timeEstimate`.
 */
export function estimateExecution({ objects = 0, images }, model = loadModel()) {
  const fixed = model.baseSeconds + model.perObjectSeconds * objects;
  const imageCount = images ?? 0;
  return {
    objects,
    images: images ?? null,
    lowSeconds: Math.round(fixed + model.perReusedImageSeconds * imageCount),
    highSeconds: Math.round(fixed + model.perUploadedImageSeconds * imageCount),
    model: { calibratedAt: model.calibratedAt, samples: model.samples },
  };
}

export function formatDuration(seconds) {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

export function formatEstimate({ lowSeconds, highSeconds }) {
  const low = formatDuration(lowSeconds);
  const high = formatDuration(highSeconds);
  return low === high ? `~${low}` : `${low}–${high}`;
}

/**
 * Extracts a calibration sample from a successful (unblocked) execution report.
 * @param {object} report Migration report.
 * @returns {object|undefined} Sample, or undefined if the report is not usable.
 */
export function calibrationSample(report) {
  if (report?.dryRun !== false || report.blockers?.length || !report.startedAt || !report.finishedAt) return undefined;
  const seconds = (Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000;
  if (!(seconds > 0) || !Number.isFinite(report.sourceObjects)) return undefined;
  return {
    source: report.source,
    target: report.target,
    startedAt: report.startedAt,
    seconds,
    objects: report.sourceObjects,
    uploaded: report.uploadedImageUrls?.length || 0,
    reused: report.reusedImageUrls?.length || 0,
  };
}

const predict = (model, { objects, uploaded, reused }) => model.baseSeconds + model.perObjectSeconds * objects
  + model.perUploadedImageSeconds * uploaded + model.perReusedImageSeconds * reused;

function solve(rows, y, active) {
  const n = active.length;
  const a = Array.from({ length: n }, () => Array(n).fill(0));
  const b = Array(n).fill(0);
  rows.forEach((row, i) => active.forEach((j, p) => {
    b[p] += row[j] * y[i];
    active.forEach((k, q) => { a[p][q] += row[j] * row[k]; });
  }));
  for (let i = 0; i < n; i += 1) {
    let pivot = i;
    for (let r = i + 1; r < n; r += 1) if (Math.abs(a[r][i]) > Math.abs(a[pivot][i])) pivot = r;
    [a[i], a[pivot]] = [a[pivot], a[i]];
    [b[i], b[pivot]] = [b[pivot], b[i]];
    if (Math.abs(a[i][i]) < 1e-12) return undefined;
    for (let r = 0; r < n; r += 1) {
      if (r !== i) {
        const f = a[r][i] / a[i][i];
        for (let k = i; k < n; k += 1) a[r][k] -= f * a[i][k];
        b[r] -= f * b[i];
      }
    }
  }
  return b.map((v, i) => v / a[i][i]);
}

/**
 * Least-squares fit of the linear model on execution samples. Coefficients that come out
 * negative (collinear or noisy features) are fixed at 0 and the rest refitted.
 * @param {object[]} samples Calibration samples.
 * @returns {object} Model with the same shape as time-estimate-model.json.
 */
export function fitModel(samples) {
  if (samples.length < FEATURES.length) throw new Error(`Need at least ${FEATURES.length} execution samples, found ${samples.length}`);
  const rows = samples.map(({ objects, uploaded, reused }) => [1, objects, uploaded, reused]);
  const y = samples.map(({ seconds }) => seconds);
  let active = FEATURES.map((_, i) => i);
  let coefficients;
  for (;;) {
    coefficients = solve(rows, y, active);
    if (!coefficients) throw new Error('Calibration samples are degenerate; cannot fit the model');
    const negative = coefficients.findIndex((value) => value < 0);
    if (negative < 0) break;
    active = active.filter((_, i) => i !== negative);
  }
  const model = Object.fromEntries(FEATURES.map((name) => [name, 0]));
  active.forEach((j, p) => { model[FEATURES[j]] = Number(coefficients[p].toPrecision(4)); });
  return { calibratedAt: new Date().toISOString().slice(0, 10), samples: samples.length, ...model };
}

/**
 * Error statistics of a model against samples, as ratios predicted/actual.
 * @param {object} model Coefficients.
 * @param {object[]} samples Calibration samples.
 * @returns {{medianAbsPercentError: number, minRatio: number, maxRatio: number}} Errors.
 */
export function modelError(model, samples) {
  const ratios = samples.map((sample) => predict(model, sample) / sample.seconds);
  const errors = ratios.map((ratio) => Math.abs(ratio - 1)).sort((x, z) => x - z);
  return {
    medianAbsPercentError: Math.round(100 * errors[Math.floor(errors.length / 2)]),
    minRatio: Number(Math.min(...ratios).toFixed(2)),
    maxRatio: Number(Math.max(...ratios).toFixed(2)),
  };
}

export { predict as predictSeconds };
