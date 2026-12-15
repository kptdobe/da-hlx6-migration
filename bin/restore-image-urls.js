#!/usr/bin/env node
import { restoreCli } from '../src/restore-cli.js';

try {
  const result = await restoreCli(process.argv.slice(2));
  if (result?.blockers.length) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
