# agent-index-filesystem-gdrive — Changelog

## [2.13.0] — <RELEASE_DATE> — sign-in reliability (c1a2), guarded writes checked afterwards, unknown arguments refused

Bundles shared library `@agent-index/filesystem` 2.4.0. Pairs with core 4.3.0; works with core 4.2.0 and 4.3.0: deploy the adapter, then publish 4.3.0 straight away.

### Added
- **Credential-store lock around token refresh and credential writes (bug c1a2; Kallista Salak, `ea0c56b`, `e380c17`, `0d98251`).** Several sessions renewing at once stay signed in; a lock that stays busy is `credential_lock_busy` with `needs_auth: false`, never `expired`; a sign-in Google rejected gives one plain "sign in again on this computer" message on every operation, including a silent renewal inside a data call.
- **PKCE (S256) and `state` on every sign-in link**, through the shared library's sign-in hooks (`createSignIn`, `signInSecrets`, `exchangeCode`, `clearSignInSecrets`, `withCredentialLock`). The redirect is unchanged, so the org's Google Cloud client needs no change.
- **No-paste sign-in outside Cowork.** `aifs_authenticate start` also starts a local listener on port 3939 (the executor with `--aifs-auth-listener`) that picks up the browser's reply; `complete` with no `auth_code` waits up to 20 s for it. Cowork keeps the paste flow. Diagnostics, without secrets, in `.agent-index/auth-listener.log`.
- **`aifs_auth_status`** reports `needs_auth` on every not-signed-in answer and adds `auth_reason` and `saved_identity` (shared library `authStatusResponse`).
- **Guarded writes are checked afterwards** (finding 135 item 1): the revision history is read straight after the upload; a version that landed between the check and the upload is pinned and put back (`REVISION_CONFLICT` `stage: after_write`, `restored` true / false / `"uncertain"`, `our_write_current`); `guard_check: "unconfirmed"` when the history can't be read.
- **`DUPLICATE_FILE`** when a create ends with two same-named files; `duplicates` on a write into a folder that already held same-named files.
- **Permission listing version 2** (`aifs_get_permissions`): `visible`, `reason`, `subject_type`, `backend_role`, `backend_role_name`, `inherited` (true, false or null), `inherited_from_id`, `inherited_via`, `item_id`, `drive_id`, `parent`, `caller_can_edit`.
- **`AIFS_VERBOSE`** traces path resolution (cache hits, Drive list calls with timings), folders, the after-write check, lock waits, org-map prefixes and a summary line; with it a renewal prints whether Google returned a new refresh token (never the token).
- `adapter.json` feature flags: `permissions_listing_version`, `rejects_unknown_args`, `write_if_revision_after_check`, `read_supports_encoding_base64`.
- **`aifs_stat` returns `modified_by`:** the email of whoever last saved the item (Drive `lastModifyingUser`), never a display name; `null` when Drive gives none. publish-updates uses it to trust a member's move report only when the member saved it (core 4.3.0 batch, finding 178).

### Changed
- **Refresh failures are classified by the shared library**: a 5xx or 429 from the token endpoint is `network_error`; `NOT_AUTHENTICATED` from a failed refresh carries the classified `reason` (it used to carry the message text).
- **`aifs_authenticate complete` accepts only the whole redirected address** (with `code` and `state`); a bare code is refused (`whole_url_required`); a stale or foreign address is refused (`state_mismatch`) and the waiting sign-in is kept. Responses carry `member_message`. The in-process 5-minute callback server is gone; `startAuth()` / `completeAuth()` now throw `INVALID_ARGS`.
- **An argument a tool doesn't take is refused** with `INVALID_ARGS` (was a warning), before any configuration or network call; `src/tool-args.mjs` replaces `src/arg-warnings.mjs`.
- **Lookups take the oldest of two same-named items** (`orderBy: createdTime`), with a warning, so every computer converges on one.
- **The path cache** (shared library) is saved only when it changed, is scoped to the drive, and expires 30 minutes after its first save.
- A lock file caught mid-rewrite (empty or half-written) is read again on the next poll before it is treated as breakable.

### Fixed
- **Trashed files** (finding 135 item 2): a cached id in the trash is dropped and never updated; a guarded write to it is `REVISION_CONFLICT` `reason: file_missing`; a create under a trashed cached parent re-creates the parent.
- **A missed lookup no longer creates a second file** (finding 135 item 3): new files are created under a lock on their path after a fresh look, in one call with their content, the lock kept fresh during a slow upload; the released lock names the file created, so the next writer adopts it by id for 5 minutes.
- **Rewrites after a failed size or end-marker check are guarded** (finding 135 item 4): only while the head is ours; a later save on top of a complete upload is success with `superseded_by`; a torn one is `REVISION_CONFLICT` `stage: verify` (guarded) or `AIFS_WRITE_VERIFY_FAILED` `superseded_before_retry` (unguarded).
- **Overwriting a file with 0 bytes** now sends an empty upload (finding 144; it was a metadata-only request and the file kept its bytes).
- **A refused create** of a file or folder is `ACCESS_DENIED` "You don't have permission to create files in {folder}." (`action: "create"`); a rate-limit or quota 403 is `BACKEND_ERROR` with its reason, everywhere; `aifs_write_batch` failure entries carry the error's fields (C2 #18).
- **The saved sign-in is replaced atomically** (temporary file, then rename), so another process never reads a half-written credential file and a write cut off part-way leaves the old one usable; a read-only credential file still reports `credential_write_failed`. New: a credential folder the adapter can't create files in now fails too (a refresh with `credential_write_failed`, a sign-in with an error naming the file) (cp-05, found by CodePath's build review; bug `20261229-8d20ea22-233425-bd56`). In 2.12.0 too.
- **Listing a folder by id that you can't see** (for example another member's My Drive folder) is `FILE_NOT_FOUND` instead of an empty list; a trashed folder is `FILE_NOT_FOUND` and a file is `NOT_A_DIRECTORY`. One extra Drive call per `aifs_list` of an id (core 4.3.0 batch, finding 175).
- **`aifs_stat` takes `resolve_modified_by`:** when Drive hides the last saver's address from the caller, the adapter matches Drive's permission id for that saver against the item's sharing list (user entries only) to find it; without the argument nothing changes (finding 182).

### Known limitations
- Between a guarded write's upload and the restore (a second or two) readers see our version; a process killed in that gap doesn't report the overwrite (the other version stays in the history).
- Two computers creating the same new file within Drive's listing lag can still make two files; on one computer, so can a write after the 5-minute marker window while Drive still doesn't list the file, or a create that failed ambiguously (a timeout or 5xx after Drive made the file). The write that sees both reports `DUPLICATE_FILE` (decision 43).
- Unverified live, confirmed in stage 4: that Drive accepts a zero-length simple media upload (T-E6), how quickly the revision list shows a new revision, and Google's renewal returning no new refresh token (SI-05).

## [2.12.0] — 2026-11-20 — org locations by plain path (CI-025)

Requires shared library `@agent-index/filesystem` 2.3.0 (bundled). Pairs with core 4.2.0.

### Added
- **Org paths resolve for every member (CI-025).** The executor builds a map of the org's top-level locations from org-config (`/org-config.json`, `/members-registry.json`, the shared root, each installed collection's folder), keeps it in `{credential_store}/org-map.json`, and seeds the path cache with it before each call. A member who isn't on the Shared Drive now reads and writes `/shared/...` and `/{collection}/...` by plain path without any drive-root query. Each folder in the map is checked to be in the org's drive; the map is rebuilt only when org-config changes. With no map (no `org_config_id` yet, or org-config unreadable) calls run exactly as before, with a note on stderr. `id:` addresses pass through unchanged.
- **`aifs_auth_status` reports `bootstrap`** (`ready`, `needs_auth`, `needs_setup`) and `member_hash`, from local state; the signed-in identity is saved to `{credential_store}/identity.json`.
- **`aifs_authenticate start` reuses a sign-in in progress** (under 10 minutes old) instead of issuing a new link; `force: true` starts over.
- **`aifs_delete` refuses an org root itself** (the shared root, a collection folder, org-config, the registry) with `PROTECTED_ORG_PATH`.

### Changed
- Search under a plain scope returns plain paths (`{scope}/{name}`) and caches them; `_idToPath` prefers a plain path over an `id:` key.
- The non-member root-listing error points to plain paths (`/shared`, `/{collection}`) instead of id anchors.
- The path cache keeps its first-written time, so its 30-minute expiry applies to an active member again.
- Caches are saved after an error too (the error path used to exit before saving).
- `scope` and batch entries are normalized like other path arguments.

### Fixed during release testing (CI-025 Phases B, C, C2; dev_source_2 FINDINGS)
- **`bootstrap` with a different sign-in account (108):** an existing member is never sent to setup because the Google account isn't the agent-index email; `needs_setup` now means no member workspace on the install (one workspace → `ready` with `identity_match: false`; several → `ready`, `member_hash` null).
- **The org map is saved when a collection folder isn't visible to the member (110):** not-found / no-access drops that folder as `not_visible` and the map is saved; other errors stay transient. Before, a member who couldn't see one listed collection rebuilt the map on every call.
- **`AIFS_VERBOSE`** prints whether the org map was built and saved, read from the saved file, or rebuilt for a newly installed collection (114, 117).

## [2.11.8] — 2026-11-12 — no startup lock sweep (calls ~4x faster on Cowork)

The fix shipped to CodePath's test channel as its 2.11.7 (`0271e43`, PR #7), rebased onto the released 2.11.7. Pairs with agent-index-core 4.1.1.

### Fixed
- **Every call read every lock file ever written (bug `locksweepcost`, CodePath live round 3, R3-A10).** On start the adapter swept `credentials/locks/`, reading each lock file to release ones left by dead processes. On a Cowork mount unlink is refused, so released locks are never deleted: one file stays per folder path ever written, each read costs ~13 ms, and after a few weeks a call spent ~3 s of its ~4.4 s there (237 files on the Dev Three admin install; the operator's grows by about one per proposal). The sweep is gone; a lock is judged only when an acquire meets it. A call now takes ~0.9 s (measured on Dev Three, all 237 files present).
- **Locks left by killed processes with a reused PID are breakable (`lockpidreuse`).** Sandboxes give every invocation the same small PID, so a lock from a killed earlier process looked like this process's own and waited out the 30 s stale timeout. Lock files now carry a per-process `nonce`; a lock with our PID and another nonce (or none) is from a dead process. `lockIsBreakable` (exported) decides: released, reused PID, dead PID, or stale.
- Two tests added (suite 71/71).

## [2.11.7] — 2026-11-10 — warnings for ignored arguments

Pairs with agent-index-core 4.1.1.

### Added
- **The executor names arguments it ignores (CI-018 Phase 1, bug f989).** An argument a tool doesn't take is still ignored, but a warning naming the tool, the argument and the accepted ones is written to stderr (`aifs-exec: warning: ...`). `aifs_write` also warns when it gets more than one of `content`, `content_file` and `content_stdin`, naming the one used (precedence unchanged: content, then content_file, then content_stdin); `aifs_write_batch` does the same per entry. stdout and exit codes are unchanged, and a warning can never fail a call. A test checks the accepted-argument lists against what the executor reads, so they can't drift apart.
- **`--help` documents `aifs_read`'s `encoding: "base64"`** in both the wrapper and the executor's JSON help (DC-001).

### Fixed
- `npm test` runs the tests in `src/` as well as `src/adapters/`.

### Corrected
- **2.11.6 entry:** the read-check error carries `reason` at the top level of the error response, not in `details.reason` (`AifsError.toResponse()` spreads `details`).

## [2.11.6] — 2026-10-17 — every read checked against the file's metadata

### Fixed
- **`aifs_read` verifies non-empty reads (bug 20260928-8d20ea22-211327-733b).** Only empty reads were checked (the 2.6.0 flakyread gate); a stale or short body from an intermediate cache or a truncated response was returned as success. Every read now fetches `size`, `md5Checksum` and `mimeType` and compares the body. On a mismatch it re-reads both metadata and body with the existing backoff (`READ_RETRY_BACKOFF_MS`), then fails with `AIFS_READ_UNRELIABLE` (`reason`: `size_mismatch` or `checksum_mismatch`, at the top level of the error). Files without an md5 (and, defensively, native Google Docs/Sheets/Slides) are not checked, and if the metadata call itself fails on a non-empty read the read still succeeds without the check. Cost: one metadata call per read.
- Source comments cite the developer collection's `marketplace-eligibility.md` for the file-integrity sentinel (core 4.1.0 retires `standards.md`).

## [2.11.5] — 2026-10-17 — honest auth status, delete fallback, stale-cache retry

### Fixed
- **`aifs_auth_status` no longer calls every refresh failure "expired"** (bug `20260822-8d20ea22-143449-a1c4`). `reason` is `expired` (invalid_grant / revoked), `network_error`, `tls_or_proxy_error`, `credential_write_failed` or `refresh_failed`, with a `detail` message; core 4.0.1 reports the connection ones instead of restarting sign-in.
- **`aifs_delete` on a Shared Drive falls back to trashing on 403 too**, and when trashing is also refused it returns the organizer/contentManager guidance instead of a bare "access denied" (bug `20260903-68dff8bf-131606-52e2`).
- **`aifs_read` re-resolves a stale cached id once** (404 after a path-cache hit) before returning `FILE_NOT_FOUND` (bug `20260822-8d20ea22-143452-d5f1`).

## [2.11.4] — 2026-10-13 — ownership transfer for My-Drive items on Shared-Drive orgs (xferitemdrive)

### Fixed
- **Ownership transfer refused every item on a Shared-Drive org (`xferitemdrive`, Dev Two live test finding 48).** `transferOwnership` returned NOT_IMPLEMENTED whenever the org has a `drive_id`, without checking where the item lives. A private library doc sits in the member's own My Drive, where Drive does allow the transfer, so no doc could ever change owner (B10). The adapter now reads the item's own `driveId`: an item inside a Shared Drive is still NOT_IMPLEMENTED; a My-Drive item is transferred. For a folder, the folder and every descendant the caller owns are transferred (a folder's ownership doesn't carry its contents); a descendant that fails is reported in `failed_items` with `partial: true`.
- **`aifs_stat` returns `drive_id`** (the Shared Drive the item lives in, `null` for My Drive; `statdriveid`, finding 39). Pointers can now record `item_drive_id`, and member-bootstrap can tell a member's own space from a Shared-Drive folder.
- **A refused permissions read names the read** (`permsverb`, finding 47). A reader's `aifs_get_permissions` said "Permission denied to share"; it now says "read permissions of". Unshare and transfer name their own operations too.
- Five regression tests added (suite 41/41).

### Also in 2.11.4 — `--help` documents every tool and argument (merged from main, gdrive#1; bugs `f848`, `e428`)
- **`--help` lists all 16 tools with their arguments** (it listed 9 tools and no arguments). `src/aifs-exec.sh` gives each tool's JSON argument signature, the three `aifs_write` content sources (`content`, `content_file`, `content_stdin`) with their limits and precedence, what `encoding: "base64"` means, `if_revision`, and that unknown arguments are ignored; the executor's JSON `--help` (`src/exec.mjs`) gains an `arguments` map and `notes`. No behaviour change.
- **README** counts 16 `aifs_*` tools (9 core, 5 access-control, 2 batch).
- **`adapter.json`: `write_supports_content_file` and `write_supports_content_stdin`** (both `true`), so a consumer can detect support (`aifs_write` has accepted both since 2.6.0).
- The `aifs_write_batch` comment in `src/exec.mjs` now says batch entries accept `content` and `content_file` only.
- Removed `dist/test_write.tmp`, an empty file committed by mistake.

## [2.11.3] — 2026-10-13 — path lookups stay in this org's drive (crossorgpath)

### Fixed
- **A member of two orgs read the other org's files (`crossorgpath`, Dev Two live test finding 34).** For an account that isn't a member of the org's Shared Drive, a top-level name that isn't found under the drive root falls back to a search across every drive the account can read. Since 2.5.1 a single result was accepted with no check, so `/agent-index-core` and `/org-config.json` resolved into another org's drive (core 3.28.1 instead of 4.0.0) and every path-read task definition came from the wrong org. The fallback now requests each item's `driveId` and only considers items in this org's drive; same-named items in other drives or My Drive are ignored (noted on stderr). A single in-drive match is still accepted when its parent is invisible; several are tie-broken by parent as before, else the lookup fails loud.
- **The persisted path cache is drive-scoped.** `path-cache.json` now records a schema number and the drive id, and a cache from an older adapter or another drive is discarded, so wrong entries resolved by 2.11.2 and earlier don't survive the upgrade.
- **`aifs_read` honors `encoding: "base64"`** (`readencodingignored`, finding 37). Before, base64 came back only when the content contained a NUL byte.
- Five regression tests added (suite 36/36).

## [2.11.2] — 2026-10-13 — direct grants on top of inherited access (getpermsinheritedmask)

### Fixed
- **`aifs_get_permissions` reports one entry per access source (`getpermsinheritedmask`, found in the agent-index-core 3.32.0 live test).** Drive returns one permission per principal per file, with `permissionDetails[]` listing each source of that principal's access. The adapter read only the first entry, so a direct grant layered on inherited access (for example a direct writer on `/shared/projects/` for a group that also inherits reader from `/shared`) was reported as *inherited*. The core permission-changes procedure then marked every such grant `verify_mismatch`, and couldn't plan removing a direct grant that coexists with inherited access. Each distinct source is now its own entry (direct ones with `inherited_from: null`), duplicate sources are merged, and `includeInherited: false` keeps the direct part of a mixed permission instead of dropping it. Four regression tests added (suite 31/31).

## [2.11.1] — 2026-07-12 — Release C.1.4.3.1 — fix aifs_get_permissions regression (getpermsinvalidownerfield)

### Fixed
- **`aifs_get_permissions` no longer requests the invalid `owner` permission field (`getpermsinvalidownerfield`).** 2.11.0's getpermsownerwriter fix added `owner` to the Drive `permissions.list` fields selector, but the Drive v3 *permission* resource has no `owner` field — so every `aifs_get_permissions` call failed with "Invalid field selection owner" (broke invite pre-state diffs, publish 6e reconcile, find-doc reconcile, transfer gate). The selector now requests only real permission fields; the owner is still surfaced (role `owner`) via the permission's `role === 'owner'` (the `p.owner === true` fallback is removed — it was meaningless). Test suite corrected to not mock a nonexistent field and now guards the selector against re-introducing `owner`.

## [2.11.0] — 2026-07-12 — Release C.1.4.3 — surface owner role (getpermsownerwriter)

### Fixed
- **`aifs_get_permissions` surfaces the true `owner` role for My-Drive items (`getpermsownerwriter`).** `_driveRoleToAifsRole` mapped `owner → writer`, so ownership couldn't be read back from the permissions list; now the owning user of a My-Drive item is reported with role `owner` (from the Drive permission's `role === 'owner'` / `owner: true` flag, with the `owner` field added to the query). `reader`/`writer`/`organizer` mappings unchanged; Shared-Drive items (no single owner) still report `organizer → writer`. Adds regression tests (suite green). OneDrive parity is tracked separately (Graph exposes the owner differently) — see `onedriveownernotsurfaced`.

## [2.10.0] — 2026-07-10 — Release C.1.4.2 — advertise batch ops + rootsilent

### Fixed
- **`batchopsnotadvertised` — `writeBatch`/`statBatch` added to `adapter.json` `supported_operations`.** They were implemented + dispatched since 2.9.0 but not advertised, so consumers that gate on `supported_operations` fell back to per-file (the timeout the batch op was meant to remove). Now discoverable + reliably used.
- **`rootsilent` — a non-Drive-member's empty root listing fails loud.** `list("/")` for a non-member returned a silent `[]` (they can't enumerate a Shared Drive they aren't a member of), which reads as "the org is empty." It now throws `AIFS_ROOT_NOT_ENUMERABLE` with guidance to address items by id-anchor (org-config `folder_id`s / `id:{fileId}`); a *member's* genuinely-empty root still returns `[]`. Regression-tested.

## [2.9.0] — 2026-07-08 — Release C.1.4.0 — batch ops (bulkuploadserial)

### Added
- **`aifs_write_batch` and `aifs_stat_batch` — many files in ONE process.** Closes bug `20260706-8d20ea22-bulkuploadserial`: the one-process-per-op exec model made the publish-updates Step 0 SHA walk and dist uploads spawn a Node process per file (impractical for hundreds of files — which pushed agents to shortcut the walk; see core `pubstep0versionmatch`). `aifs_write_batch` uploads an array of `{path, content|content_file}` with the full M2 durable read-back per file; `aifs_stat_batch` returns size + Drive `md5Checksum` per path so the Step-0 diff can run without downloading content. Best-effort (a single file's failure doesn't abort the batch; per-file results returned).
- **Duplicate-parent-folder safe by construction.** Google Drive permits same-named siblings, so unserialized concurrent writes to `/foo/bar/f1` + `/foo/bar/f2` can each create their own `/foo/bar`. `writeBatch` pre-ensures the UNIQUE set of parent dirs ONCE, up front, through the locked `_ensureParentDirs` (in-process + cross-process locks + query-before-create), then writes the files into the resolved parents — collapsing N caller processes into one and making the batch a net *reduction* in duplicate-folder risk vs N separate `aifs_write` calls. Regression-tested.

## [2.8.2] — 2026-07-06 — Release C.1.3.7 — search read-path fix

Closes bug `20260706-8d20ea22-searchpathunresolvable`, surfaced by the Agent Index Dev 1 gdrive-arm validation (admin couldn't read a cross-drive-shared library doc via agent-index).

### Fixed
- **`search()` returns a resolvable locator per result.** It set each result's `path` from an `_idToPath(f.id)` session-cache lookup with a fabricated `/${f.name}` fallback when the id wasn't cached — under the (wrong) premise that "search results aren't critical-path for path resolution." That path was not round-trippable: any caller that searched-then-read an uncached or cross-drive hit (e.g. library `find-doc` on a doc another member shared) got `FILE_NOT_FOUND` from `stat`/`read`/`exists`. Now each result's `path` is the cached human-readable path when known, else the file's **`id:{fileId}` anchor** (which `stat`/`read`/`exists`/`get_permissions` resolve directly and is cross-drive-safe), and each result also carries the raw **`id`** so callers can address it unambiguously.

### Added
- Unit tests for the search→read round trip: an uncached hit returns an `id:{id}` anchor + `id` (not `/{name}`); a cached hit keeps its real path and still carries `id`.

### Notes
- `contract_version` unchanged at `2.0.0` (additive `id` field on search results + a resolvable `path`; no op contract change).
- Bundle SHA / `bundle_built_at` recomputed at native build; `exec_bundle_checksum` updated by the build.

## [2.8.1] — 2026-07-02 — Release C.1.3.6 — member-auth parity (onedrive port)

Closes the gdrive half of member-onboarding bug `20260701-8d20ea22-memberauthbootstrap`. onedrive has had both of these since the `pkcerestart` fix; this ports them to gdrive.

### Fixed
- **`aifs_authenticate` infers `complete` from `auth_code` (`exec.mjs`).** The dispatch was `action = args.action || 'start'`, so a caller that passed the pasted code but omitted `action:"complete"` silently re-ran `start` and ignored the code — a driver without the exact contract in context could never finish (blocked a live member onboarding on Agent Index Dev 1). Now `action = args.action || (args.auth_code ? 'complete' : 'start')`, matching the onedrive adapter.
- **`startAuth` messages name the completion call.** The `awaiting_code` / `awaiting_callback` responses now tell the caller to finish by calling `aifs_authenticate` with `action:"complete"` and `auth_code` (and not to re-issue `start`), so the completion contract is discoverable from the response itself — matching onedrive's self-documenting message.

### Notes
- `contract_version` unchanged at `2.0.0`. No behavior change to any data op; auth-dispatch + message only.
- Bundle SHA / `bundle_built_at` recomputed at native build; `exec_bundle_checksum` updated by the build.

## [2.8.0] — 2026-07-01 — Release C.1.3.5 — M2 write-integrity parity

Companion to core 3.22.5. Ports the C.1.3.4 OneDrive M2 durable read-back to gdrive so cross-backend write-integrity is verified, not inferred. Reference: `/shared/reference/ms365-adapter/59-gdrive-arm-M2-and-mitmcadefer-design.md`.

### Added
- **M2 — durable committed-size read-back in `write()` (HIGH).** After a write, the adapter now (a) checks the create/update **response** `size` against the bytes sent, and (b) independently re-reads the **committed** size via a fresh `fields=size` metadata GET and compares again. Catches torn/partial commits of **non-sentinel** content — JSON config, binaries — that the sentinel re-read never covered (the sentinel path only fires for text ending in `AIFS:FILE-END`; ms_install_10's `collection.json` shipped at 31030/32402 bytes and would slip past a response-only check). Expected byte count is computed correctly for both text (`Buffer.byteLength(…, 'utf-8')`) and `base64:` binary (decoded length). Best-effort reads (transient errors ride the 500ms/1s/2s backoff; an unreadable size returns null = "cannot confirm", never a false failure); on a confirmed mismatch it rewrites once, then throws `AIFS_WRITE_VERIFY_FAILED` with `{ path, expected_bytes, actual_bytes, verify: 'durable-readback' }` — the same contract shape as onedrive 2.4.0. `size` was added to the `fields` of all three `doWrite()` branches to enable the response-size check.

### Notes
- `contract_version` unchanged at `2.0.0` — internal write-verification logic only, no contract change.
- Bundle SHA-256 and `bundle_built_at` are recomputed at native build time (host-side); `exec_bundle_checksum` in `adapter.json` is updated by the build.

## [2.7.0] — 2026-06-29 — Release C.1.3.3 — bootstraplinkunavailable parity

Backfilled retroactively (2.7.0 shipped without a changelog entry).

### Added
- **`web_url` in `stat`** (via Drive `webViewLink`) so invite-member can put a real clickable bootstrap-download link in the welcome email, matching the onedrive adapter (K3 welcome-email-link parity). Additive field; no scope change.
- **`.gitattributes`** — autocrlf protection for the repo (C.1.3.2 line-ending guard, ported to gdrive).

## [2.6.0] — 2026-06-09 — Platform Reliability

Release record: core-improvements `releases/platform-reliability/`. Closes bugs `20260604-8d20ea22-143415-2837` (F4), `20260608-8d20ea22-233527-clicap`, `20260609-8d20ea22-flakyread`; tail-loss prevention for `20260608-8d20ea22-003039-trunc`.

### Fixed
- **F4 — byte-exact reads**: the exec layer emitted `aifs_read` string results via `console.log`, appending a trailing newline to every file read and poisoning hash/diff comparisons fleet-wide. String results now go through `process.stdout.write` unchanged; structured (JSON) output is unaffected.
- **flakyread — no more silent empties**: `read()` never returns empty content for a file whose metadata reports non-zero size — it stat-gates, retries with backoff (500ms/1s/2s), and throws `AIFS_READ_UNRELIABLE` if the backend keeps returning empty. Transient NOT_FOUND on resolution gets one cache-busted re-resolution before `FILE_NOT_FOUND`. Genuinely empty / genuinely missing files behave exactly as before.

### Added
- **`content_file` / `content_stdin` on `aifs_write`** (closes clicap): payloads can be read from a local file path or stdin, bypassing the ~128KB single-CLI-arg cap. With `encoding: "base64"`, file/stdin payloads are treated as raw binary and encoded by the executor. The `content` arg path is unchanged.
- **Sentinel-aware write verification** (standards.md § "File-integrity sentinel"): when written text content ends with an `AIFS:FILE-END` encoding, the adapter reads back post-write and confirms the marker survived; one rewrite attempt, then `AIFS_WRITE_VERIFY_FAILED`. Unstamped and binary content: zero overhead. Exported helpers `detectSentinel` / `AIFS_SENTINEL` for tooling reuse.
- **Unit test suite** (`src/adapters/gdrive.test.js`, `node --test`, mocked Drive): 14 tests covering sentinel detection (all four encodings + negatives), flakyread retry semantics, and write-verification pass/heal/fail paths. Live binary round-trip and large-write tests are in the release test plan (S1).

## [2.5.1] — 2026-06-08

### Fixed

- **bin5 — binary upload (HIGH).** `write()` with `base64:`-prefixed content now wraps the decoded Buffer in a `Readable` stream before handing it to the googleapis media writer. The writer calls `part.body.pipe()`, which threw `part.body.pipe is not a function` on a raw Buffer — so no PNG/JPG/binary file could be created or updated. Strings are unaffected. (Surfaced by brand-book manage-assets logo upload.)
- **db13 — duplicate-name resolution (HIGH).** The non-Drive-member drive-root fallback in `_resolvePathToId()` previously ran an unconstrained global name search (`corpora: allDrives`) and silently picked the first match — resolving the WRONG same-named folder when more than one was accessible (e.g. `/shared/{name}`, or strays in the member's My Drive). It now disambiguates by parent **as a tie-breaker applied only when there is more than one candidate**: (1) exactly one accessible match → use it as-is (NO parent filter — a non-member's view of a directly-shared folder frequently omits the inaccessible drive-root parent, so filtering a single legitimate match would wrongly resolve the whole tree to null); (2) multiple matches → keep those whose parent is the drive root, and if exactly one remains use it, otherwise FAIL LOUD with the candidate list; (3) `id:{folderId}` anchors bypass name search entirely. (bug 20260606-62a14c43-230135-db13)

### Deferred

- **F4 (aifs_read trailing newline)** is NOT changed here. read() returns raw UTF-8 with no appended newline; the spurious trailing newline originates in the exec output layer, and altering the read output contract requires a dedicated caller-regression sweep. Deferred to its own focused effort to avoid destabilizing callers that already compensate.

### Behavior change note

- The db13 fail-loud path can surface an explicit "ambiguous path segment" error where the adapter previously returned a silently-wrong folder. This is intended — loud beats wrong — but admins should be aware the error is new.

All notable changes will be documented here.

Format: [MAJOR.MINOR.PATCH] — YYYY-MM-DD

---

## [2.4.1] — 2026-10-13 — companion to core 3.7.4

### Fixed

- **Non-admin onboarding blocker, properly this time** (closes bug `20260522-8d20ea22`, high severity). Verified empirically against two real accounts (Bill: Drive-member; testproduction: non-Drive-member). 2.4.0 attempted this fix but shipped with a broken `corpora: 'allDrives'` + `driveId` combination that the Drive API rejects ("driveId must be specified if and only if corpora is set to drive"). 2.4.1 replaces it with three coordinated changes:

  1. **`_detectDriveMembership()` (new)** probes Shared Drive membership at first need via fail-open `drives.get(driveId)` — 200 → member; 404 → non-member; other → rethrow. Result cached on the adapter instance.

  2. **`_listParams()` (new)** branches every `files.list` query based on membership:
     - Member: `corpora: 'drive'` + `driveId` (the pre-2.4.0 admin path — known good)
     - Non-member: `corpora: 'user'` (no `driveId` — required by the Drive API constraint)
     Both branches set `supportsAllDrives: true` + `includeItemsFromAllDrives: true` when `driveId` is configured.

  3. **Drive-root fallback for path-walking** in `_resolvePathToId`: when an "in parents = `driveId` and name = X" query returns 0 results for a non-Drive-member, fall back to global name search with `corpora: 'allDrives'`. Non-Drive-members cannot enumerate the Drive root itself (`'driveId' in parents` returns nothing), but global name search returns entries they have direct access to. This is what allows path-walking from drive root to succeed for non-Drive-members once invite-member 1.3.0 has applied the direct shares.

  All four `corpora: 'drive'` literal sites in 2.3.0 (and the broken `corpora: 'allDrives'` + `driveId` sites in 2.4.0) now route through `_listParams()`. The single remaining `corpora: 'allDrives'` reference is the intentional drive-root fallback.

  **2.4.1 requires invite-member 1.3.0 (shipping in agent-index-core 3.7.4) for the direct-share grants that make path resolution work for non-Drive-members.** Existing non-admin members need a one-time backfill — see core 3.7.4 release notes.

### Notes

- Bundle SHA-256: `cf6402129a2f807cb859833b1661ba0be977d499dae0420e438033762f790408` (was `60529b80…b952c10e95` in 2.4.0; original `0381116983…d0a423bd3` in 2.3.0).
- `contract_version` unchanged at `2.0.0` — this release fixes internal logic; no contract change.
- **2.4.0 should NOT be installed.** It is broken (Drive API rejects every list operation for any user). 2.4.1 supersedes it. Members who already applied 2.4.0 should run `@ai:update` to pick up 2.4.1 immediately.
- **Empirical verification (this time):** `tmp/aifs-exec-241.bundle.js` tested against Bill's and testproduction's actual gdrive credentials with the full two-account suite (`test-final.mjs`): 13 of 13 operations pass. Bill: membership=true, all reads/lists succeed. testproduction before direct share: membership=false, listing fails gracefully with PATH_NOT_FOUND. testproduction with direct share on `/shared/` (simulating invite-member 1.3.0): all reads/lists succeed and return the same entries Bill sees.

### Retro lesson explicit

The 2.4.0 bug shipped because the WS1 pre-build empirical-verification step couldn't run from the build session (no OAuth credentials). Mechanical bundle verification passed (correct strings in bundle) but the API constraint was never tested. 2.4.1 was written by uploading testproduction's actual credentials and running the two-account suite BEFORE the version bump. This pattern is now adopted as the gdrive-adapter release requirement: any change touching `files.list` query parameters or `drives.get` MUST run the two-account empirical suite before commit.

---

## [2.3.0] — 2026-05-20

### Fixed

- **`share()` actually implements `inherit: false`.** Pre-2.3.0 the option was accepted from callers but discarded with `void options.inherit;`. The original comment cited a Shared-Drive-non-member assumption that doesn't hold when the recipient is already a drive member (e.g., an all-members group). On the client-intelligence install (per-instance ACLs underneath an all-members-Writer parent), the gap surfaced as: every collection member retained Writer access on every instance via inherited parent permissions, regardless of the explicit grant. Documented as the V1 limitation in idea `helper-spec-needs-inherit-passthrough`. Identified during the 3.7.3 release blocker check.

  **New behavior:** when `options.inherit === false`, `share()` first calls `drive.files.update` with `inheritedPermissionsDisabled: true` on the file resource (the Drive-canonical mechanism for limited-access folders; works on both Shared Drives and My Drive), then proceeds to the existing `permissions.create` call. Order is deliberate — disabling inheritance first prevents any transient window where the recipient has broader (inherited) access than intended.

  **Permission requirement:** setting `inheritedPermissionsDisabled` requires `organizer` role on the Shared Drive (or `owner` on My Drive). If the applying user (whoever's OAuth token is in effect — typically the user who clicked Accept on the permission-helper review page) lacks that role, `share()` raises `AccessDeniedError` with an actionable message before the explicit grant runs. No partial state results.

  **Return shape:** `share()` now also returns `inherit_disabled: <boolean>` alongside the existing fields, confirming to callers what semantics were applied.

  **Backward compatible:** specs without `inherit` (or with `inherit: true`) behave exactly as 2.2.x. Only `inherit: false` triggers the new path.

  Companion: agent-index-core 3.7.3 ships the helper-spec v1.1 plumbing (validate.js + apply.js + page.html + the skill spec) that propagates `inherit` from caller specs through to this adapter. Closes bug `20260519-8d20ea22` (the broader permission-helper trust-contract realignment) end-to-end with respect to the inherit-passthrough piece; client-intelligence callers activate the `inherit: false` use case in the same release (per the V1 limitation note in `helper-spec-needs-inherit-passthrough`).

### Notes

- `adapter.json` version 2.2.2 → 2.3.0. `package.json` version 2.2.2 → 2.3.0. `contract_version` unchanged at 2.0.0 (no contract change; just an implementation fix). `supported_operations` unchanged. Bundle SHA-256 changes; `bundle_built_at` refreshed.
- No other op semantics change. `unshare()` does not touch `inheritedPermissionsDisabled` — once set, the flag persists across share/unshare cycles. Re-enabling inheritance when the last explicit grant is removed is intentionally out of scope; it's a separate semantic worth its own idea if ever needed.
- A preflight check that warns when a spec uses `inherit: false` against an adapter advertising `contract_version < 2.0.0` is filed in core-improvements `helper-spec-needs-inherit-passthrough` section 4 (deferred from 3.7.3, stays in the parent idea).

---

## [2.2.2] — 2026-05-07

### Fixed

- **`aifs_delete` no longer misdiagnoses permission denials as `FILE_NOT_FOUND`.** Closes bug `20260416-62a14c43` (open 21 days). On shared drives, Drive's `files.delete` returns `404` for permission denials (not `403`) when the caller lacks the organizer/contentManager role. The pre-2.2.2 code interpreted "404 from delete + same file ID returned by re-resolve" as "Drive really doesn't have it" and threw `FileNotFoundError`. The inference was backwards — the same ID coming back from `_resolvePathToId` (which queries `files.list`) means Drive *did* find the file, so the 404 from `files.delete` was a permission signal, not a missing-file signal. The new logic disambiguates: re-resolve → if file exists, throw `AccessDeniedError` with an actionable message ("On shared drives, files are typically owned by the drive itself; removing them requires the organizer or contentManager role. Ask your Workspace admin to remove the file…"). If re-resolve finds nothing, still throw `FileNotFoundError` (negative-existence case unchanged). The existing trash-via-update fallback inside `driveRemove` is unchanged — that path still runs first for writers who CAN trash.

### Changed

- **`AccessDeniedError` constructor accepts an optional `detail` argument** (in `agent-index-filesystem/src/errors.js`). Backward-compatible: existing one-arg and two-arg call sites work unchanged. New three-arg form lets callers attach actionable guidance to the error message. Used by the gdrive delete-permission-denial diagnostic above.

## [2.2.1] — 2026-05-04

### Fixed

- **Bundle now contains the v2.0 contract ops it advertised in 2.2.0.** The 2.2.0 release added the source-level implementations of `aifs_share`, `aifs_unshare`, `aifs_get_permissions`, `aifs_search`, and `aifs_transfer_ownership` to `src/adapters/gdrive.js` (582 lines) and dispatcher cases to `src/exec.mjs` (60 lines), and bumped `adapter.json` to declare them in `supported_operations`. But `dist/aifs-exec.bundle.js` was never rebuilt — the shipped bundle was byte-identical to 2.1.3, so every call to a v2.0 op returned `UNKNOWN_TOOL` at runtime. Bug `20260502-8d20ea22-2` documented the gap. **2.2.1 is the rebuilt bundle**; the same 5 ops are now actually runnable. New bundle SHA `d1b7ffa040617f4985510e584960f1ad79f0c3bb667ca6399d87a9ad95e4ac9f` (was `ce57443eca9e17d786fffe14efe12dab026a75ed9d7a278872807c4d6f692fcc`). Bundle size 1854225 bytes (was 1833685; +20540 bytes for the new op handlers). `--help` now reports all 14 tools (was 9 in the broken 2.2.0).

- **`supported_operations_pending: []` is now honest.** The 2.2.0 manifest left this field empty despite 5 declared ops being unimplemented at runtime; the field's purpose is to broadcast exactly that gap. With 2.2.1 it remains `[]` because nothing is actually pending now, but the next time we declare ops without runtime support, we'll populate this field accurately rather than skip it.

### Notes

- This release is the no-implementation companion to the implementation work that landed in commit `4e8eec7` ("feat: 2.2.0 — full v2.0 adapter contract implementation," 2026-04-30). The original commit added all five op implementations to source but didn't rebuild the bundle before commit. The commit message even included a TODO at the bottom (*"Before publishing 3.1.0 to org installs, run: `npm run build:exec`"*) — the rebuild step was known but skipped. 2.2.1 is the rebuild.
- Combined with `agent-index-core` 3.3.0's `permission-change-helper` skill and binary, the v3.1.0+ admin task family (`invite-member`, `remove-member`, etc.) is now end-to-end functional pending the consumer-side rewrite tracked in the `admin-tasks-use-permission-plan-pattern` core-improvements idea.
- A new preflight check (`preflight-bundle-vs-supported-ops`) is filed in the developer-collection ideas to catch this class of release-discipline failure at upstream-release time rather than in production.

---

## [2.2.0] — 2026-04-30 (defective)

**Note:** This release advertised the v2.0 contract ops (`share`, `unshare`, `getPermissions`, `search`, `transferOwnership`) in `adapter.json` but the bundle was the 2.1.3 build. Every call to a v2.0 op returned `UNKNOWN_TOOL`. Use 2.2.1 instead.

The source-level work was done in this commit and remains valid; only the bundle was stale. See 2.2.1 above for the rebuild that delivers what 2.2.0 promised.

---

## [2.1.3] — 2026-04-19

### Fixed

- Shared-drive delete behavior, overwrite-based locks, binary write encoding.

---

## [2.1.2] — 2026-04-15

### Fixed

- Lock-leak cleanup, copy/delete stale-cache, sandbox OAuth, quiet output.

---

## Earlier history

See `git log` on this repository for releases prior to 2.1.2.
