# da → hlx6 migration: open questions

Context: DA sites are being moved from the **da** backend (da-admin, Cloudflare R2) to the **hlx6** backend (helix-api-service, AWS S3). The migration copies content, versions and images directly at the storage level, because sites can contain millions of objects.

We analysed the code of both backends and compared three test sites:
- `sample-content-da`: on da
- `sample-content-hlx6`: the same content, created by hand on hlx6
- `sample-content-hlx6-migrated`: the empty target of the migration

Details: [02 storage model](02-storage-model.md), [03 differences](03-content-structure-differences.md), [04 migration rules](04-migration-rules.md).

Each question below states the problem, why it matters, and the options. **Rec.** marks the option we propose; it is open for discussion.

## Summary

| # | Topic | Blocks the migration? | Needs a decision from | Status |
|---|---|---|---|---|
| 1 | [Site cutover: keep the content bus id stable](#1-site-cutover-keep-the-content-bus-id-stable) | **yes** | helix team | decision made; deploy [`content.fixedContentBusId`](https://github.com/adobe/helix-config-storage/pull/326) before cutover |
| 2 | [Original dates are lost](#2-original-dates-are-lost) | no (data kept, not displayed) | helix team, product | issue filed: [#458](https://github.com/adobe/helix-api-service/issues/458) |
| 3 | [Edit history without a saved version](#3-edit-history-without-a-saved-version) | no | product | open |
| 4 | [Images that cannot be uploaded](#4-images-that-cannot-be-uploaded) | per site | product | open |
| 5 | [Comments](#5-comments) | per site | product | deferred |
| 6 | [File types hlx6 does not accept](#6-file-types-hlx6-does-not-accept) | per site | product, helix team | open |
| 7 | [File names that collide after renaming](#7-file-names-that-collide-after-renaming) | per site | product | open |
| 8 | [Site config and permissions](#8-site-config-and-permissions) | **yes** | helix team | open |
| 9 | [Access for the migration](#9-access-for-the-migration) | **yes** | account admins | proposal ready |
| 10 | [hlx6 accepts writes into `.trash/`](#10-hlx6-accepts-writes-into-trash) | no | helix team | reported |

"Per site": blocks only the sites where the case occurs. The pre-flight check (`bin/preflight.js`) detects and counts these before anything is written.

---

## 1. Site cutover: keep the content bus id stable

**Team decision.** When changing a project's content source from da to hlx6, its `contentBusId` must remain stable.

**Problem.** Every site has a `contentBusId`. It names the folder that holds the site's **images** (`helix-media-bus/{id}/`) and its **preview and live content** (`helix-content-bus/{id}/`).

The id is not chosen; it is calculated from the content source URL each time the site config is saved:

```
contentBusId = sha256(content.source.url)[0..59]
```

This is `updateContentSource()` in `@adobe/helix-config-storage` (3.6.0), called on every config `create()` and `update()`. A stored value that doesn't match the URL is overwritten.

The current config-storage code derives the id from the content source URL, so changing the URL would normally change the id even though the site name stays the same:

PR [helix-config-storage#326](https://github.com/adobe/helix-config-storage/pull/326) adds `content.fixedContentBusId` as an explicit override. When set, config-storage keeps that ID instead of deriving a new one from the source URL; when unset, the existing URL-derived behavior remains. After this support is deployed, set the override to the site's current `contentBusId` while the source still points to DA. At cutover, change the source URL and retain the override. This preserves the existing content and media bus paths.

The migration does not edit site configuration or derive content bus IDs. Supply the same ID for the DA and hlx6 scopes when preserving the bus, so media lookup and upload continue to target the existing folder.

| | content source URL | contentBusId |
|---|---|---|
| before | `https://content.da.live/{org}/abc` | X |
| after | `https://api.aem.live/{org}/sites/abc/source` | Y |

Confirmed on the test sites: `sample-content-da` → `cdb7c31a…`, `sample-content-hlx6-migrated` → `8a228067…`, both matching the formula.

**Why it matters.** If the config update recomputes the ID (as current code does), the site starts reading from Y, which is empty:
- **The live site shows nothing**, because no page is previewed or published under Y.
- **Images are missing**: the ones previewed on da stay under X.
- The CDN cache for X is purged on the config change (`AdminConfigStore.purge`).

Re-saving the migrated documents is not enough; the preview and live state must exist under Y too. Preserving X avoids this failure mode.

**Impact of the decision.** If the id is preserved:
- the preview/live folder remains addressable, avoiding a blank site or republishing all pages;
- images already in the da site's media folder are already in the hlx6 site's folder;
- the migration only needs to add missing/new media there, via the hlx6 media API, and migrate source objects/versions.

**What remains open is how the platform guarantees this.**

| | Approach | Pros | Cons |
|---|---|---|---|
| A | Preserve the existing ID as explicit config during upgrade; stop unconditionally recomputing it on source URL changes | Simple mental model; existing preview/live/media stay put | Requires config validation and every contentBusId consumer to accept a stable ID |
| B | Add an explicit da-to-hlx6 upgrade operation that carries the ID forward | Makes the transition atomic and auditable | Requires a migration/upgrade endpoint and operational workflow |
| C | Maintain an old-source-ID to new-source-ID alias | Does not change the ID invariant | Adds indirection to every content/media lookup and cache path |

The selected mechanism is `content.fixedContentBusId`; see the [main migration flow](../README.md#main-migration-flow) for the operator sequence. The override must be available before cutover.

**Cutover gate:** confirm the config-storage release with this override is deployed before changing the source URL. Keep the fixed ID through cutover and rollback, then verify preview, live content, and media before resuming authoring.

---

## 2. Original dates are lost

**Problem.** The migration stores original dates as `doc-last-modified` and `version-date` metadata, but hlx6 currently ignores those fields when rendering dates. It shows S3 `LastModified`, which S3 sets at write time and no client can change. Consequently migrated documents and versions show the **migration date**.

| Date shown in da.live | hlx6 reads it from | Can the migration set it? |
|---|---|---|
| Document "last modified" | S3 `LastModified` | no |
| Folder listing dates | S3 `LastModified` (listing) | no |
| Version date | S3 `LastModified` of the version | no |
| Version author, comment, "doc last modified" | metadata | yes |
| Version order | version id, sortable by time | yes: ids are generated from the original time |

**Why it matters.** Authors rely on the history to know what changed when, and every page would look edited on the same day.

**Options**

| | Approach | Pros | Cons |
|---|---|---|---|
| A | Accept it | No work | History loses its dates; confusing for authors |
| B | hlx6 reads an optional date from metadata (`doc-last-modified` on documents, `version-date` on versions) and falls back to `LastModified` | Small API change; the migration already writes these values, so no re-run | Folder listings still show the migration date unless the listing also reads metadata (one extra request per item) |
| C | B, plus the listing reads metadata | Complete | Listing cost |

**Rec.** B. The migration writes the original dates in metadata now, so they are preserved whatever is decided.

**Tracking issue.** [adobe/helix-api-service#458](https://github.com/adobe/helix-api-service/issues/458) requests metadata-date fallbacks for source GET/HEAD, file listings and version history.

---

## 3. Edit history without a saved version

**Resolved by the proposed activity log.** da keeps an edit log per document
(`.da-versions/{id}/audit.txt` and archives): editing sessions plus saved-version
events. [adobe/helix-api-service#556](https://github.com/adobe/helix-api-service/pull/556)
and [adobe/helix-audit-logger#595](https://github.com/adobe/helix-audit-logger/pull/595)
provide a target JSONL activity log separate from restorable versions.

The migration converts active and archived files into this format. Edit-only
events stay edits, saved-version events reference migrated snapshots, and all
recorded actors and timestamps are retained. Malformed records are logged with
their original lines in the private report and skipped, without blocking valid
history or content. Missing snapshots produce warnings and no dangling links.
Raw source files remain in the snapshot for analysis.

**Deployment dependency.** Confirm compatible history reader and logger changes
are deployed before cutover. See [migration rules §4.1](04-migration-rules.md#41-audit-history).

---

## 4. Images that cannot be uploaded

**Policy.** Follow api-service HTML POST's target keep rules (main target AEM page/live URLs, `./media_`, and Dynamic Media delivery). Other references, including `content.da.live` URLs and third-party images, are upload candidates. Successful uploads are rewritten; each failure keeps its original URL and logs an error with source-page references. Images can still fail:
- the URL no longer exists
- the regular media upload request is too large for API Gateway/Lambda (about 5 MB); this is an ingestion limit, not a delivery limit. The media validator permits larger files (default 20 MB), and issue #403 proposes direct/presigned upload to bypass the request-body cap.
- an SVG is rejected because it contains scripts
- the type is not supported

**Why it matters.** Failed image fetches/uploads no longer abort migration. Preserving the original reference does not restore an unavailable image or guarantee later target authoring compatibility; api-service POST itself still rejects failed interning.

**Options**

| | Approach | Pros | Cons |
|---|---|---|---|
| A | Keep a failed source-site URL; report it | Page data preserved | Requires explicit fallback approval; large source-site uploads still need a supported route |
| B | Replace with a placeholder; report it | Page saves | Content changed silently on the live site at next publish |
| C | Don't migrate the page; report it | Explicit | Page missing after migration |

**Current behavior.** Attempt all non-kept candidates, keep failed URLs unchanged, report each error, and continue. For larger candidates, a direct-upload path may still be needed to eliminate the warning; delivery limits are not ingestion limits.

---

## 5. Comments

**Problem.** da.live comments (`.da/comments/{docId}/*.json`, since 2026-09-10) are a da-only feature. On hlx6 sites da.live turns them off: the hlx6 API doesn't return the document id that comments are attached to.

**Options**

| | Approach |
|---|---|
| A | Copy comment JSON using ordinary file migration, preserving its path and data but not restoring comment functionality |
| B | Add comments to hlx6 (expose the document id, define where comments are stored), then migrate them, re-attached to the new document ids |

**Status.** A for data preservation: `.da` has no special migration classification, exclusion, or comment blocker. Comment JSON migrates like other JSON files. B remains deferred; copying the files does not reattach them to new document IDs or enable the HLX6 comment UI.

---

## 6. File types hlx6 does not accept

**Problem.** The migration supports `.avif .csv .gif .html .ico .jpeg .jpg .json .md .mp4 .pdf .png .svg`. da stores any file type (e.g. `.txt`, `.xml`, `.docx`, `.webp`). Target API support must also be available for migrated types.

**Options**

| | Approach | Pros | Cons |
|---|---|---|---|
| A | Don't migrate them; report them | Simple | Files lost unless the owner moves them elsewhere |
| B | Extend the hlx6 list (`CONTENT_TYPES`) | No loss | hlx6 change; each type needs validation rules |

**Rec.** First measure which types exist on real sites (the pre-flight check counts them), then decide per type.

---

## 7. File names that collide after renaming

**Decision.** Preserve existing source folder and file names exactly. `my_page.html`, `my-page.html`, and `my page.html` remain distinct storage keys. Actual duplicate target paths remain blocking; folder marker, version, and trash layouts still follow backend requirements.

Target read/authoring API compatibility for unusual names remains a separate validation concern. Existing target objects written with the old normalized mapping are not automatically renamed or deleted; destination conflict protection remains in force.

---

## 8. Site config and permissions

**Status.** da stores org and site config, including permissions, in Cloudflare KV (`DA_CONFIG`). The migration now copies the site's stored config into the target helix config service's `editor.da` property, after content migration. Org config is not copied, and DA permissions are not translated into helix permissions.

**Questions for the helix team**
- What additional org config or permission translation is required for site cutover (see 1)?
- How do da permissions (path-based, per group) map to hlx6 permissions?

---

## 9. Access for the migration

**Problem.** The migration writes into production buckets that hold every site. A bug must not be able to touch another site.

**Proposal** (details in [01 access and tooling](01-access-and-tooling.md)):
- **One role**, `da-hlx6-migration`, that has **no access by itself**.
- Each run assumes it with tags naming the sites (`org`, `da-site`, `hlx6-site`, `da-content-bus-id`, `hlx6-content-bus-id`). The policy only grants access to the folders built from those tags.
- **Never delete**; no bucket or ACL changes.
- Images go through the media API, so the role needs no write access to the media bucket.
- The code also refuses any write outside the site being migrated.
- On R2: a separate read-only token.

**Needed from account admins:** review [the role policy](../infra/aws/migration-role-policy.json) and [trust policy](../infra/aws/trust-policy.json), set the operator principal, create the role.

If option 1B is chosen, the role also needs write access to `helix-content-bus/{hlx6-content-bus-id}/`.

---

## 10. hlx6 accepts writes into `.trash/`

**Problem.** The hlx6 API lets a client write a file directly into the reserved `.trash/` folder. The result looks like a deleted file but has no original path, and no version from before the delete, so it can't be restored. Deleting through the API works correctly.

**Status.** Reported: [adobe/helix-api-service#456](https://github.com/adobe/helix-api-service/issues/456). It doesn't affect the migration, which sets the original path itself.

---

## Resolved
- **Versions of deleted da documents:** migrated as versions without a document, which is how hlx6 itself behaves after the trash is emptied.
- **Bucket names:** prod uses `helix-source-bus` and `helix-media-bus` (verified with read access).
- **Image upload procedure:** official media API; the media hash `"1" + sha1(size + first 8 KiB)` was verified against a real image ([04 §8](04-migration-rules.md#8-images-r9-upload-procedure)).
