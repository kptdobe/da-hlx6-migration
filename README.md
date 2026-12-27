# da-hlx6-migration

Tooling and analysis to migrate DA projects from the **da** backend (da-admin, Cloudflare R2)
to the **hlx6** backend (helix-api-service, AWS S3 "source bus").

## Objectives
1. Utils to read and write both backends at the storage level.
2. An exhaustive list of content structure differences between the two backends.
3. A migration util writing directly to S3, able to handle projects with millions of objects.

## Docs
- [00 - Plan](docs/00-plan.md)
- [01 - Access & tooling](docs/01-access-and-tooling.md)
- [02 - Storage model: da vs hlx6 (from source code)](docs/02-storage-model.md)
- [03 - Content structure differences (empirical, sample projects)](docs/03-content-structure-differences.md)
- [04 - Migration rules](docs/04-migration-rules.md)
- [05 - Architecture (ADR)](docs/05-architecture.md)
- [Open questions](docs/open-questions.md)

## Reference projects
- da: https://da.live/#/kptdobe/sample-content-da
- hlx6: https://da.live/#/kptdobe/sample-content-hlx6

## Main migration flow

`content.fixedContentBusId` keeps the existing content and media bus when the site's content source changes from DA to HLX6. The property is owned by config-storage, not this migration tool; wait until the [config-storage support](https://github.com/adobe/helix-config-storage/pull/326) is deployed before using it.

1. Record the DA site's current `contentBusId`. Set `content.fixedContentBusId` to `true` in the site config that will be switched, while its source URL still points to DA. When the source has this flag, the migration uses its `contentBusId` for both the DA and HLX6 scopes so media is read from and written to the same bus.
2. Check blockers and inspect the source and target state. Keep DA authoring active for this read-only preparation.

	```bash
	node bin/preflight.js -v <org>/<da-site>
	node bin/dump.js -b da <org>/<da-site>
	node bin/dump.js -b hlx6 <org>/<hlx6-site>
	```

3. Run `node bin/migrate.js <source-org/source-site> <target-org/target-site>` and review its dry-run report. Source and target may belong to different organizations. Resolve blockers and target conflicts before execution. If the target already holds content authored on HLX6 that must be preserved, add `--keep-existing` (see [Keeping existing target content](#keeping-existing-target-content)).

4. Freeze DA edits, then execute with a fresh source snapshot using `--refresh-source -x`. A successful run ends with the [cutover](#cutover) (only when source and target are the same site). To verify the target before cutting over, add `--no-cutover` and run `bin/cutover.js` after step 5. Keep the freeze in place through verification and cutover.

5. Dump the migrated HLX6 target and compare it with the DA snapshot. Confirm the expected content, versions, audit history, and media.

	```bash
	node bin/dump.js -b hlx6 <org>/<hlx6-site>
	node bin/compare.js analysis/<org>/<da-site>/da analysis/<org>/<hlx6-site>/hlx6
	```

6. Make sure the [cutover](#cutover) completed, verify preview/live content and media, then resume authoring on HLX6.

### Cutover

After a successful content migration, `-x` cuts the target site over automatically, in this order:

1. Site config `content` (`https://api.aem.live/<org>/sites/<site>/config.json`) is updated in a single request: `fixedContentBusId: true`, the current `contentBusId` unchanged, and `source` replaced by `{ "type": "sourcebus" }`. The pin is crucial: without it, the config service derives a new content bus ID from the source URL and existing preview and publish content is lost. The run then re-reads the config and fails loudly if the content bus changed.
2. The [`DA_SITE_BACKENDS`](https://dash.cloudflare.com/852dfa4ae1b0d579df29be65b986c101/workers/kv/namespaces/90c6a793da054676b11134d647f0aeaf/metrics) KV entry `<org>/<site>` (lowercase) is set to `hlx6`, only after the config update succeeded.

Requirements:
- `CLOUDFLARE_API_TOKEN` in `.dev.vars`: a Cloudflare API token with **Workers KV Storage: Edit** on the DA account. `-x` refuses to start without it unless `--no-cutover` is given or source and target differ. Access is not probed in advance; a denied write fails the cutover only.
- The DA identity needs `config:write` on the target, and `config:ops` to change `fixedContentBusId` (or the source of a site with `cdn.prod.host`).

The cutover never runs when the source and target differ (`<source-org/source-site>` ≠ `<target-org/target-site>`): `-x` then only migrates content, does not require `CLOUDFLARE_API_TOKEN`, records `cutover.status: "skipped"` with `reason: "source-differs-from-target"`, and prints no cutover steps.

The cutover refuses to run if the target's configured content bus differs from the one the migration used. If it fails (e.g. a permission error), the content stays migrated, the KV entry is left unchanged when the config step failed, and the summary prints the re-run command. Each step is skipped when already done, so re-running is safe:

```bash
node bin/cutover.js <org>/<site>                                  # dry run: reads config and KV only
node bin/cutover.js <org>/<site> -x --content-bus-id <targetContentBusId-from-report>
```

Without `--content-bus-id`, `bin/cutover.js` keeps the content bus currently configured. The JSON report records progress under `cutover`. With `--no-cutover`, or if the cutover fails, the summary also prints the equivalent manual steps.

`bin/migrate.js` supports arbitrary source and target organizations/sites. Execution resolves and validates both content bus IDs from live site configs and assumes a migration role scoped to the target. Legacy string-valued `fixedContentBusId` settings remain supported. The runner copies a fresh snapshot; it does not provide live delta synchronization or delete source objects.

## CLI usage
Credentials and runtime settings are loaded from the local, git-ignored `.dev.vars` file; its non-empty values take precedence over shell variables. It holds the R2 read-only token and optional AWS profile/role settings and DA token override. Migration preparation and execution can obtain temporary AWS credentials through browser login; copied AWS keys are not required. Keep the file's mode owner-only (`chmod 600 .dev.vars`).

```bash
npm install
node bin/dump.js -b da   <org/site>             # download a site to analysis/<org>/<site>/da
node bin/dump.js -b hlx6 <org/site>             # download a site to analysis/<org>/<site>/hlx6
node bin/compare.js <da-dump> <hlx6-dump>       # structural diff
node bin/preflight.js -v <org/site>             # migration blockers for a da site
node bin/cutover.js <org/site>                  # (re-)run the HLX6 cutover; dry run without -x
npm test && npm run lint
```

Migration is dry-run by default. Without site arguments it uses
`kptdobe/sample-content-da` → `kptdobe/sample-content-hlx6-migrated`.
For another site pair:

```bash
node bin/migrate.js --dry-run adobecom/da-events kptdobe/da-events-migrated
# Download and retain source content for body-dependent validation, without remote writes:
node bin/migrate.js --full-validation adobecom/da-events kptdobe/da-events-migrated
```

Default inventory uses listings, with no source body/header reads or DA
authentication unless folder exclusions require metadata reads (see below).
It is not a readiness guarantee: orphan detection, migration planning, image
planning, destination ownership and project-config comparison require full validation.
Reports include source/target stored object counts, byte totals, inventory
categories, warnings, blockers, skipped checks and resolved bus IDs.
Reports are owner-only JSON files under `analysis/<source-org>/<source-site>/`; `-o` selects a new path.
Every generated output belongs under an `analysis/<org>/<site>/` folder.

### Execution time estimate

Every report includes `timeEstimate` and its summary prints it: after a dry run as
`Estimated execution time`, after an execution as actual vs estimated. It estimates the wall-clock
time of `--refresh-source -x` (including sign-in and cutover) with a linear model:
`base + perObject × objects + perImage × images`. Dry runs cannot tell which images the
media bus already holds, so the range spans all images reused (low) to all uploaded (high).
Inventory-only dry runs do not count images, so their estimate is a lower bound.

Coefficients live in `src/time-estimate-model.json`. After real migrations, refit them on
every successful execution report under `analysis/`:

```bash
node bin/calibrate-estimate.js           # print current vs refitted model error
node bin/calibrate-estimate.js --write   # save the refitted model
```

### DAM images

Sites often reference images on a DAM (e.g. a legacy AEM `https://www.example.com/content/dam/...`).
By default HLX6 copies every external image into the media bus on editor saves and
previews, and so does the migration; the stored source then shows `media_...` URLs
instead of the DAM URLs. HLX6 keeps images matching the site config's
`content.source.externalImageUrlPrefixes` unchanged
([adobe/helix-api-service#653](https://github.com/adobe/helix-api-service/pull/653)).

Full validation and execution detect DAM image URLs (a `dam` path segment or host
label) before any write and group them by suggested prefix (e.g.
`https://www.example.com/content/dam/`). If any is not covered by a kept prefix,
the run is **blocked** until a decision is given:

- keep them as DAM references: `--keep-image-prefix <prefix>` (repeatable, one per
  DAM host or path). The migration does not upload them, and the cutover adds the
  prefixes to `content.source.externalImageUrlPrefixes`;
- or copy them into the media bus: `--intern-dam-images`.

Both can be combined (kept prefixes stay external, the rest is copied). Prefixes already
in the target's `content.source.externalImageUrlPrefixes`, and the DA-era
`features.html2md.externalImageUrlPrefixes` (site, profile or org), count as kept and
are carried into `content.source` at cutover. The report's `damImages` lists each
prefix with URL and object counts, examples and the decision (`none`, `keep`,
`intern`, `required`). The cutover keeps existing prefixes and fails if the config
service drops them; for a skipped cutover, pass the same prefixes to `bin/cutover.js
--keep-image-prefix`. Inventory-only dry runs skip this check (`dam-images` in
`skippedChecks`).

### Persistent activity logs

Every CLI migration, inventory and full-validation run also writes a private
`<report-path>.logs/` directory, including runs launched from the browser UI.
Its location is printed before credentials are loaded, included in the final
summary, and saved as `activityLog.directory` in the JSON report.

```bash
tail -n 50 -F analysis/<org>/<site>/<report-name>.json.logs/current.jsonl
```

LLM agents running migrations must use this log instead of redirecting console
output, so a human can follow the run; see [AGENTS.md](AGENTS.md).

Logs are written immediately as JSON Lines, independently of console/UI
throttling. Each record has a UTC `timestamp`, increasing `sequence` and `type`.
They include stage starts/completions/failures, listing and source-entry progress,
excluded entries, each planned/prepared/written object, document-to-image
references, per-image reused/uploaded/failed outcomes (with the replacement
`mediaUrl`/`relativeUrl`), errors and the final result. The JSON report's
`imageMappings` lists every original image URL with its media URL and the source
keys referencing it ([migration rules §8](docs/04-migration-rules.md#8-images-r9-upload-procedure)).
Images matching a kept image prefix are left unchanged, listed in
`externalPrefixImageUrls` and reported as an `external-image-url-prefixes` warning
(see [DAM images](#dam-images)).
Entry records retain source/target keys, counters and statuses where applicable.
Credentials, request headers and raw source documents are not dumped.

`current.jsonl` rotates at **10 MiB** into numbered files such as `000001.jsonl`.
`tail -F` follows the replacement automatically. All parts are retained; a single
oversized record stays intact rather than being truncated. For offline or LLM
analysis, read numbered parts in order, then `current.jsonl`. Logging failures
are surfaced as errors, not silently ignored. Directories are owner-only (0700)
and files are owner-only (0600); logs can contain confidential paths, URLs and
error details. Protect them like snapshots/reports and remove them manually.

### Storage diagnostics and snapshots

Storage failures identify the operation and exact bucket/key (or listing prefix),
HTTP status, service error code, and available retry/request IDs. The JSON report
also records these fields under `storageError`. An SDK `UnknownError` is not a
root-cause diagnosis: use its HTTP status to distinguish missing objects (404),
access failures (401/403), or throttling/service failures (429/5xx). Errors during
body downloads or gzip decoding retain the same object context. Raw SDK responses,
credential fields, and response bodies are not included in the diagnostic report.
Full validation/execution retains an owner-only source snapshot under `tmp/`,
with bodies, a manifest and a completion marker. Incomplete snapshots cannot be
reused. `--source-dump <directory>` selects a local snapshot; `--refresh-source`
refreshes it from DA. Snapshots and reports contain confidential site data:
they are git-ignored and must be removed manually when no longer needed.

If execution stops after completing its source snapshot, resume without another
download:

```bash
node bin/migrate.js <source-org/source-site> <target-org/target-site> \
  --execute --resume --source-dump tmp/<completed-snapshot>
```

Resume requires a complete snapshot with all bodies and matching completion counts.
It compares the selected live source keys, ETags, stored sizes and modification
times (at HTTP-date second precision) with the snapshot before loading bodies
or writing anything. Changed,
added or missing source objects block resume; use `--refresh-source` instead.
Keep DA edits frozen through verification and cutover. Resume does not bypass
target conflicts or overwrite protection. Full validation and execution obtain
DA authentication before loading or downloading source bodies.

Execution additionally requires the dedicated `da-hlx6-migration` AWS role, the R2 read-only credentials, and a DA auth token whose identity is authorized for DA config/image reads and target `media:upload`, `config:read`, and `config:write`. The runner obtains one token from the pinned `da-auth-helper` dependency, or uses `DA_CONFIG_TOKEN` if supplied, and shares it across these API calls. It first checks the token against `https://api.aem.live/profile`. If the token is rejected even though it hasn't expired (e.g. a revoked session), the runner clears it, opens the browser to sign in again, waits, then continues. A rejected `DA_CONFIG_TOKEN` stops the run instead. No separate target-specific bearer tokens are required. Put the R2 settings, `CLOUDFLARE_API_TOKEN` (see [Cutover](#cutover)) and any optional AWS profile/role settings in `.dev.vars`, then run `node bin/migrate.js <source-org/source-site> <target-org/target-site> --refresh-source -x`. It has no delete path and refuses unplanned target objects.

### AWS / KLAM browser authentication

Migration preparation and execution reuse a cached AWS browser session, or valid
existing AWS credentials. Missing or expired credentials trigger `aws login`.
Sign into KLAM to establish an AWS console session if needed, then select that
operator session in the AWS login browser window. There is no need to copy
access keys or session tokens.

Prerequisites:
- **AWS CLI 2.32.0 or newer** (`aws --version`). Older or missing installations
  produce an explicit upgrade/install error.
- The KLAM operator role must allow AWS local-development sign-in; ask an account
  administrator to grant the AWS-managed `SignInLocalDevelopmentAccess` policy
  or equivalent permissions. This belongs on the operator role, not the scoped
  migration role. See [AWS browser-login setup](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html).

Browser login uses the dedicated `da-hlx6-migration-login` profile, independently
of `AWS_PROFILE`. This avoids conflicting with copied access keys in `default`
or another existing profile, which remain untouched. Existing credentials can
still be read through the normal AWS credential chain. Before opening login, the
helper saves `us-east-1` as the login profile's region so first-time sign-in does
not prompt for a region in the terminal.
AWS CLI manages the login profile in `~/.aws/config` and
short-lived authentication data in `~/.aws/login/cache`; this is not a
zero-local-cache flow. The helper does not write `~/.aws/credentials` or copy
AWS secrets into `.dev.vars`. Explicit browser sign-in takes precedence over
copied credentials for the running UI session. SDK credential refresh reuses
the browser session until reauthentication is required.

The UI restores usable saved sessions on first load, including after a server
restart, without opening browser login. It checks the AWS providers and validates
credentials with STS; missing or expired sessions require sign-in rather than
opening an unsolicited login window. Successful AWS validation is cached until
the next periodic check or near credential expiry. The UI's **Sign in with
AWS / KLAM** button still explicitly starts a fresh browser login without running
a migration; analysis and validation recheck authentication when needed.
Only authentication status, expiry metadata and actionable errors reach the
browser, never AWS keys or session tokens. Network and storage authorization failures are not
silently treated as expired sessions. AWS and DA sign-in remain separate.
Execution still assumes the existing migration role with the same scope tags;
this feature does not change IAM trust or storage permissions. R2 access still
requires the read-only credentials in `.dev.vars`.

DA's `da-auth-helper` persists the Adobe token and its `expires_at` timestamp in
`~/.aem/da-token.json`. Startup reuses an unexpired token with the helper's
60-second clock-skew margin. Legacy cached tokens without expiry require sign-in.
`DA_CONFIG_TOKEN` takes precedence unless a fresh browser login was explicitly
requested for the running UI session. For an environment token, a JWT `exp` claim
is used when available; opaque tokens show **Expiry unavailable**, never an
invented lifetime. Expiry metadata is not proof of authorization: DA rejection
or revoked site permissions still require corrective action.

Session lifetimes are shown on the sign-in cards and throughout later workflow
steps, with absolute local expiry times, remaining time and warnings for DA tokens
with at most 30 minutes remaining. Status refreshes every 30 seconds when idle and
with progress polling during a run. AWS expiry refers to the current credentials,
not the overall browser-login session: SDK refresh can extend credentials only
while that session remains valid, and its deadline is not provided. Copied AWS
keys without expiry show **Expiry unavailable**; the internal 15-minute
revalidation schedule is not presented as credential expiry.

DA tokens cannot refresh silently, and a running job retains its initial token.
Renew DA sign-in before a long run if the remaining lifetime is insufficient.
Neither expiry display nor AWS refresh guarantees an uninterrupted migration.
The tool adds no separate token store and never puts credentials in browser
storage or reports.

Standalone dump commands continue to use the standard AWS credential chain.
To reuse the browser session with them, select its profile, for example
`AWS_PROFILE=da-hlx6-migration-login node bin/dump.js -b hlx6 <org/site>`.

Any stored object under the target site's prefix requires explicit `--overwrite`
for execution, including objects from a prior identical migration. This is
checked before source downloads and again before uploads/writes. `--overwrite`
permits only planned overwrites; unplanned target objects and config conflicts
still block migration. Without `-x`, it makes no remote changes.

### Keeping existing target content

When the HLX6 target already holds content authored there that must stay as-is,
use `--keep-existing` (UI: **Scope options → Keep existing destination objects**)
instead of `--overwrite`; the two cannot be combined.

```bash
node bin/migrate.js --full-validation --keep-existing <source-org/source-site> <target-org/target-site>
node bin/migrate.js --keep-existing --refresh-source -x <source-org/source-site> <target-org/target-site>
```

- Target objects without migration provenance (`da-source-sha256` metadata) are
  never written: planned objects at those keys get status `kept`.
- The DA versions and audit segments of a kept path's document are skipped
  (status `kept-history`), so no unattached history is created.
- Unplanned target objects, such as the native history of kept pages, are allowed
  and left untouched.
- Objects from a previous run of this migration keep normal resume rules:
  identical objects are `exists`; changed ones still block.
- Other writes remain conditional (`IfNoneMatch: *`); a target object appearing
  after inspection still fails the write rather than being replaced.

Reports include `keepExisting`, `keptObjects` and per-key statuses.

Without any option, a new HLX6 site is not empty: site creation leaves audit logs
(`.versions/{doc-id}/audit/*.jsonl`) of its own documents. Unplanned target audit
logs whose document ID is not part of the plan are ignored, left unchanged and
reported as an `ignored-target-audit-logs` warning. Any other unplanned target
object (content, versions, audit logs of planned documents) still blocks.

### Ignoring folders

Use repeatable `--ignore-folder` options in inventory, full validation or execution:

```bash
node bin/migrate.js --dry-run adobecom/da-events kptdobe/da-events-migrated \
  --ignore-folder /drafts/esp-dev \
  --ignore-folder /drafts/esp-stage
```

Paths are absolute relative to the source site, case-sensitive and literal
(no globs or URL decoding). A trailing slash is optional. Exclusions cover
folder markers, nested files/sidecars, all versions and audit logs associated
with ignored current-file IDs, and version snapshots whose metadata path points
into an ignored folder (including orphan versions). A similarly named sibling
such as `/drafts/esp-dev-other` is not excluded by `/drafts/esp-dev`. The site root
and dot/empty path segments are rejected.

Whenever folders are excluded, version snapshots and audit segments are retained
only for selected current document, sheet or folder IDs, including selected trash
owners when `/.trash` is not excluded. History without a retained owner is omitted,
so historical paths cannot resurrect excluded or deleted content. Owner IDs are
resolved before version body reads; older local snapshots are reselected using
their manifest metadata before bodies are loaded or images collected. Without
folder exclusions, orphan-history migration retains its existing behavior.

**Cost:** prefix checks are cheap, but DA stores history by document ID rather
than folder. DA IDs are random UUIDs (or caller-supplied GUIDs), not hashes of
the path; updates and moves retain the stored ID, so generating an ID locally
cannot recover the existing history folder. With stored history, live runs HEAD
ignored non-media current objects to resolve IDs, then HEAD remaining versions
to check path hints. Media, including trashed media, have no DA version history
and need no identity metadata reads. History already matched by an ignored ID
needs no HEAD or GET. Sites without history need no
extra metadata reads. Large histories can therefore add significant latency and
metadata-request charges, even in inventory mode. Requests use the configured
download concurrency (`--concurrency`, default 24).
With folder exclusions, retained non-media current objects also need identity
metadata reads; history without a live owner needs no version metadata reads.

Excluded bodies are never downloaded, snapshotted, parsed for images or written.
If an ignored current object disappears after listing, its metadata 404 is logged
as skipped, not a blocker. It remains excluded with `metadataStatus: not-found`;
remaining version snapshots are still checked against the ignored folder paths.
Other metadata errors, and missing objects selected for migration, still fail.
Local dumps reuse manifest metadata without remote reads; missing required
metadata is an explicit error. Reports list normalized `ignoredFolders`,
excluded keys with `reason: ignored-folder`, and `folderExclusionMetadataReads`.
Source counts and bytes describe only selected objects. Filtered snapshots record
their exclusions and cannot be reused with fewer exclusions; refresh instead.
Target inventory and conflict protections are unchanged, and exclusions never
delete existing source or target objects.

### Project config and images

Execution reuses existing images in the target media bus before attempting uploads.
It hashes original image bytes from the source snapshot where available, otherwise
fetching the image, and checks the target content bus ID's media folder. Only a
404 triggers a media API upload; other lookup failures are reported as image
errors. Identical hashes share one lookup/upload per run. Existing images can be
reused above the regular upload size limit. Progress and reports distinguish
reused image URLs, actual uploads and failed URLs; cached aliases count as reused.
Existing TIFF media is reusable even though the regular API cannot ingest new
TIFFs. Each image failure is logged immediately with its URL and error reason.

Project config is read from `https://admin.da.live/config/{source-org}/{da-site}` and rewritten into `editor.da` of the target site's `config.json`, using a property-only `POST` to `https://api.aem.live/{target-org}/sites/{hlx6-site}/config/editor/da.json`. Top-level properties starting with `:` (including `:properties`) are excluded. Each sheet is replaced by its own `data` array, preserving its name and row values except for same-site DA URL rewrites described below; sheet wrappers (`total`, `limit`, `offset`, `:colWidths`, etc.) are discarded. For example, `{ "data": { "data": [...] }, "alex": { "data": [...] } }` becomes `{ "data": [...], "alex": [...] }` under `editor.da`. Sheets without a data array are rejected. Other target settings are preserved. Missing DA config is skipped; identical target row arrays are resumable; unrelated differences in existing sheet rows are rejected. Previously migrated configs containing metadata, sheet wrappers or legacy URLs are converted only when their rows match the source after URL rewriting. Full-validation dry runs only read and report the planned config migration.

The DA auth token is captured without printing it. Supply a helper-issued `DA_CONFIG_TOKEN` in the local environment file to override the local helper. Confirm that the authenticated identity has all required permissions before execution. Config conflicts are checked before content writes, and the config is written after content migration succeeds. The private run report includes `projectConfig` status, URL rewrites and warnings, not full config contents or authentication headers. References may contain sensitive URL parameters; protect reports like source snapshots.

### Same-site DA URLs

Editor settings and transferred HTML, JSON and SVG (including trash and version
snapshots) rewrite absolute HTTP(S) and protocol-relative URLs on the exact
`admin.da.live` and `content.da.live` hosts when their owner/site matches the
source. The destination owner/site is used, including cross-owner migrations:

| Legacy URL path | Destination path under `https://api.aem.live/{target-org}/sites/{hlx6-site}` |
|---|---|
| `content.da.live/{source-org}/{da-site}/{path}` | `/source/{path}`; extensionless documents gain `.html`, directories gain `index.html` |
| `admin.da.live/source/{source-org}/{da-site}/{path}` | `/source/{path}` |
| `admin.da.live/list/{source-org}/{da-site}/{folder}` | `/source/{folder}/` |
| `admin.da.live/config/{source-org}/{da-site}` | `/config/editor/da.json` |

Queries, fragments and encoded paths are retained. References to other sites or
owners, org-level URLs, published `aem.page`/`aem.live` URLs and binary media stay
unchanged. Unmappable same-site admin routes (such as UUID versions or copy/move)
remain unchanged with `unrewritten-da-urls` / `unrewritten-da-config-urls` warnings;
these still require client changes. A URL rewrite does not adapt request bodies
or response formats.

Full-validation dry runs report planned content `urlRewrites` and
`projectConfig.urlRewrites`; inventory-only dry runs skip URL discovery.
Execution reports content rewrites after image handling. Source snapshots,
original-body ownership hashes, unchanged JSON formatting and numeric literals
are preserved; only affected JSON string tokens are re-encoded.
Invalid JSON string escapes fail full validation with the source key rather than
writing a corrupted rewrite.

Image uploads follow the target site's API keep rules. Failed image fetches or
uploads retain their references, with same-site DA URLs rewritten to the source
API, and are reported individually as warnings; successful uploads retain the
existing `./media_...` rewrite. Images are fetched using original URLs before
general DA URL rewriting. Progress and reports retain completed write
and image counts if a later operation fails.

### Structured content

Structured Content (SC) schemas and documents are stored as HTML on DA and as JSON on HLX6.
SC is rare, so the conversion is gated: after the plan is built, a byte check looks for
`/.da/forms/schemas/*.html` or HTML bodies containing both `da-form` and `x-schema-name`.
Only then is the SC module (and the SC SDK) loaded; other sites run unchanged. Inventory-only
dry runs do not read bodies and do not check SC; use `--full-validation`.

The converters come from [kozmaadrian/migrate-sc-to-helix6](https://github.com/kozmaadrian/migrate-sc-to-helix6)
(rules S1–S6 and D1–D6 of the SC migration wiki page), built on `@adobe/da-sc-sdk`:

| DA source | HLX6 target |
|---|---|
| `/.da/forms/schemas/{name}.html` | `/.da/forms/schemas/{name}.json`, wrapped as a document schema `{ metadata, data }` |
| `{path}.html` with a `da-form` block and an `x-schema-name` row | `{path}.json`, `{ metadata: { schemaName, ... }, data }` |
| SC trash items and version snapshots | Converted to JSON as well; on failure kept as HTML with an `sc-conversion-skipped` warning |

- The `.html` of an SC document is never written to HLX6, so no cleanup is needed. Plans keep
  the original HTML body, so ownership checks on reruns are unchanged. Conversion runs last at
  transfer time, after image uploads and DA URL rewrites, so `<img>` sources become media bus
  paths (`./media_…`) in the JSON.
- A schema that cannot be wrapped, a document the SDK cannot convert, or a converted key that
  collides with another source object (e.g. `x.html` and `x.json`) is a blocker. The report
  lists them under `structuredContent.failures`.
- Documents are validated against their converted schema. Validation errors
  (`sc-validation-errors`), unknown schemas (`sc-schema-not-found`), schema issues
  (`sc-schema-issues`) and image URLs that stay absolute (`sc-non-media-bus-images`) are warnings.
- Generated audit activities, trash `doc-path`, version `doc-path-hint` and same-site DA URLs that
  point to a converted document use the `.json` path.
- HLX6 DA reads `editor.path` rules only from the site config. For SC sites, org-level rules
  (`https://admin.da.live/config/{org}`) covering the source site are copied into the migrated
  site config, and rule prefixes move to the target org/site (`projectConfig.editorPaths`).
  SC folders without a form editor rule are reported as `sc-editor-path-missing`.
- `bin/compare.js` matches a DA `.html` SC document with its HLX6 `.json` (`convertedToJson`);
  bodies are not compared.

Customers must still preview/publish the `.json` documents and switch clients from the SC
delivery worker to the EDS `.json` URLs.

### Audit history

DA's active `.da-versions/{id}/audit.txt` and archived `audit-*.txt` files
migrate to gzip-compressed JSONL under `.versions/{doc-id}/audit/`.
The active file becomes `audit.jsonl`; archive names use their first valid
activity's zero-padded timestamp and deterministic ID. Archive boundaries are
preserved, including histories without a current document.

The conversion targets the storage schema proposed in
[adobe/helix-api-service#556](https://github.com/adobe/helix-api-service/pull/556)
and [adobe/helix-audit-logger#595](https://github.com/adobe/helix-audit-logger/pull/595).
Confirm compatible reader/logger changes are deployed before cutover.
Edit sessions remain edits, not fabricated versions. Original timestamps,
all actor emails (lowercased), paths and labels are retained; saved-version
events link to migrated version IDs. Missing or unsupported snapshots produce
warnings and retain the event without a snapshot link.

Malformed records do not block migration: valid records in the same file still
migrate. Each skip is logged with its source key, 1-based line number and reason.
The owner-only report's `malformed-audit-records` warning also contains the raw
line for further analysis; the source snapshot retains the original files.
Treat these diagnostics as confidential site data. Unavailable source objects
still fail normally. Dump/compare reports count active and archived audit
records on both backends; subtract reported skipped records from DA totals.

## Roll back to DA

Stop authoring and drain editor saves before the export. Keep both stores frozen until the
restore and preview checks are done. Set `--since` to the time the site switched to Helix 6,
including its timezone.

```bash
mkdir -p analysis/example/site
node bin/way-back.js export example/site example/site \
  --since 2026-10-11T19:00:00Z --out analysis/example/site/way-back
```

For a cutover window, add `--s3`. Use a site-scoped AWS profile with list and read access to
the site's prefix in `helix-source-bus`. It lists exact keys and uses
S3's write time, so copies appear even when they keep older `doc-last-modified` metadata. It
fetches only changed files and recent trash. The default is five request starts per second
across lists and reads (`--rate 1` through `--rate 5`). The export stops on an error, including
throttling, and does not publish a manifest for an incomplete run. Keep writers stopped for
the whole listing and download. At five requests per second, 3,000 requests take about ten
minutes before transfer time. Plan the window around changed files, recent trash and list pages.

Without `--s3`, the source API checks the history of pages and sheets whose dates predate the
switch. This is slower on large sites and relies on activity records arriving. The site log
can help explain a change, but its delivery is asynchronous and bulk entries can omit file
details. Neither export depends on preview. They list trash entries only if the original
path no longer exists. Don't purge trash during the rollback window; compare with a cutover
inventory if a deletion might already have been purged. The API path can miss older dates on
binary copies and paths the caller can't read. It refuses bytes if the API normalized the
requested filename to another file. If the API rejects a folder name with `400 Invalid folder
path`, the export continues and lists that subtree as not checked in `manifest.json` and the
summary. Check those folders or re-export with `--s3` before relying on the export, especially
for deletions. Other listing errors still stop the export.

`--path /file.html` (repeatable) exports exact requested files regardless of date. A complete
local `bin/dump.js -b hlx6` dump also works with `--snapshot <dump-dir>`. `--path` and
`--snapshot` export current files only, without deletions.

The forward tool now keeps paths unchanged. To undo renames from an earlier migration, pass
`--map paths.json` with source paths as keys and original DA paths as values. Use decoded,
site-relative names such as `{ "/new-name.html": "/original name.html" }`. The restore encodes
names for DA and refuses paths that resolve to the same name. The S3 export checks these
against unchanged keys too. If a storage key contains a percent escape, map it explicitly:
`{ "/annual%20report.html": "/annual report.html" }`. `--prefix /rehearsal` puts a test
restore under one DA folder. The manifest binds the export to one exact destination site.

HTML, sheets and SVG keep their content apart from URL changes. Relative `media_` links become
absolute URLs on the source site's `aem.page` host. In an in-place rollback, keep the same
content bus ID: Helix 5 can then use the same site's media hashes. `--image-report` can reuse an
unambiguous original DA image address from the forward report; `--media-base` sets a different
HTTPS media origin. A test restore to another site needs access to the source site's images.
Review any `about:error` warnings; the export can't recover an image whose address was lost.

Before restoring, have ops restore `content.source` to DA, set `DA_SITE_BACKENDS` to `da`,
disable `HLX6_DUAL_WRITES` for the site, wait for routing to settle, and keep all other writers
stopped. Have authors clear the cached `hlx6-upgrade` decision and reload before reopening
authoring. The restore checks for DA's legacy response headers. The Helix 6 bridge also rejects
the DA-specific GUID on source writes. DA's native routing alone cannot prove dual writes are
off. `--legacy-ready` confirms these checks and the freeze; it does not change routing.

```bash
node bin/way-back.js restore example/site analysis/example/site/way-back
node bin/way-back.js restore example/site analysis/example/site/way-back -x --legacy-ready
```

Review the dry run before adding `-x`. The restore skips files that already contain the export
bytes. It refuses to replace a file changed in DA since the switch. Before replacing a page or
sheet it creates and reads back a labelled DA version, then writes with the file's ETag. An
absent path could be new or could have been deleted in DA. Check the dry run's `create` paths
against the cutover inventory; add `--create` only after confirming them. DA doesn't version SVG
and other binaries, so the tool can create them but won't replace them. Structured Content
schemas and forms need a separate format conversion and are refused.

Review deletions separately, including both paths of a rename. Add `--delete` to include the
exported trash entries. Deletion runs last and stops on conflicts or refusals. The tool only
deletes individual pages and sheets, after making a labelled version. **Keep the freeze in
place:** DA does not enforce the client's ETag on version creation or deletion, and a concurrent
delete can turn a source update into a create. The restore cannot make those operations atomic.

The tool reads back every changed path, writes `restore.jsonl`, and stops on HTTP 429. Wait
for `Retry-After` and rerun the same command; don't change the bundle between runs. Ctrl-C
stops after the current file. If a version was made but its verification did not finish, review
the journal and the DA version before trying that path again. If a process was killed and left
`.restore.lock`, remove the lock only after confirming no restore is running.

When the run finishes, `force-preview.json` lists changed delivery paths for `forceUpdate` and
lists removed paths separately. Review conflicts and refusals even if this file exists. The tool
does not change config, preview, publish, or take down removed pages. It restores current
content, not Helix 6 versions, authors, dates, or activity history. Writes use the current DA
session from `~/.aem/da-token.json`. The tool neither prints nor refreshes the token. Keep the
export and its logs in the ignored `analysis/` tree.

## Experimental browser UI

```bash
npm run ui
```

Open the printed loopback-only `http://127.0.0.1:3000` URL; do not expose or proxy
the server. It uses the same authentication helper and storage clients as the migration CLI.
The guided workspace has five steps, with only the current step on screen:

1. **Sign in** to DA / Adobe and AWS / KLAM. Both accounts must be connected
   before starting analysis. Valid saved sessions are restored automatically.
   Each sign-in button explicitly starts a fresh browser sign-in. Review the
   displayed session lifetimes before a long run.
2. **Select a site** using the source organization and site / repository name.
   Optionally choose a different destination and enter ignored folders, one per line.
   The target site configuration must already exist. Create it manually before
   starting analysis; this tool does not create site configurations. A target
   configuration 404 stops preparation with this instruction. After creating it,
   run analysis again.
3. **First-pass analysis** loads aggregated site configurations and runs the
   listing-based inventory and path checks. It does not download source bodies;
   folder exclusions may require metadata requests. Review blockers, warnings,
   destination occupancy and content-bus preservation before continuing.
   This first pass does not establish migration readiness.
4. **Full dry run** requires an explicit **Start full dry run** action. It downloads
   selected source content into a private local snapshot, builds the migration
   plan and checks destination ownership, project configuration and image
   candidates. Large sites can take a long time and use substantial local disk.
   Live progress shows the current operation's counts, not a guessed overall percentage.
5. **Review report** summarizes planned object actions, image candidates,
   configuration changes, blockers and warnings. Inventory, configuration and
   JSON details remain available without cluttering the main view.

The UI never executes remote writes, uploads images or changes site configuration.
Running the content migration and switching the content source to HLX6 are future
steps, not enabled actions. Resolve blockers and review warnings before any real
migration; a dry run neither freezes the source nor authorizes cutover.

Completed steps can be revisited when idle. Changing site selection or exclusions
invalidates the displayed analysis. Site selection and ignored folders are saved
in browser local storage; tokens, configurations and reports are not.
One preparation runs at a time. Reloading reconnects to an active job or the latest
matching report until the server stops or another preparation starts. Full
validation retains the matching first-pass summary for review, including after a
failed dry run. Lost connections require reconnecting before another action.
Snapshots and JSON reports remain on disk and must be removed manually when no
longer needed. Configurations, snapshots and reports can contain confidential site
data: do not share the UI or leave the server running unnecessarily.
