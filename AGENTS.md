# Agent instructions

## Running migrations

When the user asks for a migration (including "full migration" or "migrate and cut over"), run the whole flow end to end without stopping for confirmation between steps. Only involve the user when something goes wrong (blockers, failures, unexpected state).

- Run the full-validation dry run and the execution as one chained command, so the execution only starts when the dry run has no blockers (`bin/migrate.js` exits nonzero on blockers):

	```bash
	node bin/migrate.js <source> <target> --full-validation && node bin/migrate.js <source> <target> --refresh-source -x
	```

- `-x` includes the cutover. Do not run separate cutover dry runs or ask before cutting over. Use `--no-cutover` only if the user asks for it.
- If the dry run is blocked by DAM images (`damImages.decision: "required"`), do not choose: report the suggested prefixes with their URL and object counts and ask the user whether to keep them as DAM references (`--keep-image-prefix <prefix>`, repeatable) or copy them into the media bus (`--intern-dam-images`). Then re-run both commands with that decision.
- If the run is blocked or the cutover fails, diagnose it from the report and activity log, then report to the user. After fixing the cause, re-run only the failed part (e.g. `node bin/cutover.js <target> -x --content-bus-id <targetContentBusId>`).
- After success, report the outcome: objects written, config state, `DA_SITE_BACKENDS` value.

## Time estimates

- Every dry-run report to the user must include the estimated execution time printed in the summary (`Estimated execution time: ...`, also `timeEstimate` in the JSON report).
- After every real execution (`-x`), compare the summary's actual vs estimated time, then recalibrate: `node bin/calibrate-estimate.js`. If the refitted model's median error is not worse, save it with `--write` and commit `src/time-estimate-model.json`.

Applies to every `bin/migrate.js` run: dry runs, full validation and real executions (`-x`).

- Do not redirect, pipe, `tee` or otherwise capture console output to a file (no `> file`, `2>&1 | tee`, `| tail`, etc.). Let the command print to the terminal as-is.
- Use the persistent activity log instead. Each run writes JSON Lines to `<report-path>.logs/current.jsonl`; the path is printed at start (`Activity logs: ...`) and saved as `activityLog.directory` in the JSON report.
- Report the activity log path to the user as soon as the run starts so they can follow it:

	```bash
	tail -n 50 -F analysis/<org>/<site>/<report-name>.json.logs/current.jsonl
	```

- To check progress or diagnose failures, read the log file (and the JSON report), not the console. Logs rotate at 10 MiB into `000001.jsonl`, `000002.jsonl`, ...; read numbered parts in order, then `current.jsonl`. Search with targeted reads (`grep`, `jq`, bounded `tail`) rather than dumping whole files.
- Logs and reports may contain confidential paths, URLs and error details. Keep them under `analysis/<org>/<site>/` (git-ignored) and do not copy them elsewhere.

See the README section "Persistent activity logs" for the log format.
