# Agent instructions

## Running migrations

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
