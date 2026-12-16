#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  MODEL_FILE, calibrationSample, fitModel, loadModel, modelError,
} from '../src/time-estimate.js';

const USAGE = `Usage: node bin/calibrate-estimate.js [--write] [--dir analysis]

Refits the execution time estimate on all successful migrate.js -x reports under
<dir>/<org>/<site>/*.json and prints current vs refitted error. --write saves the
refitted coefficients to src/time-estimate-model.json.`;

try {
  const { values } = parseArgs({
    options: {
      write: { type: 'boolean' },
      dir: { type: 'string', default: 'analysis' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
  } else {
    const samples = [];
    for (const org of await fs.readdir(values.dir, { withFileTypes: true })) {
      if (org.isDirectory()) {
        for (const site of await fs.readdir(path.join(values.dir, org.name), { withFileTypes: true })) {
          if (site.isDirectory()) {
            const dir = path.join(values.dir, org.name, site.name);
            for (const file of (await fs.readdir(dir)).filter((name) => name.endsWith('.json'))) {
              try {
                const sample = calibrationSample(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')));
                if (sample) samples.push(sample);
              } catch {
                // Not a migration report (or unreadable); ignore.
              }
            }
          }
        }
      }
    }
    const current = loadModel();
    const fitted = fitModel(samples);
    console.log(`Execution samples: ${samples.length}`);
    console.log('Current model:', JSON.stringify(current), modelError(current, samples));
    console.log('Refitted model:', JSON.stringify(fitted), modelError(fitted, samples));
    if (values.write) {
      await fs.writeFile(MODEL_FILE, `${JSON.stringify(fitted, null, 2)}\n`);
      console.log(`Wrote ${MODEL_FILE.pathname}`);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
