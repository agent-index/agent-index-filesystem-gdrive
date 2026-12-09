# agent-index-filesystem-gdrive

Google Drive adapter for the agent-index remote filesystem. Implements the `aifs_*` tool interface for Google Drive and Shared Drives via the Google APIs.

## Overview

This adapter implements the `BackendAdapter` interface from `@agent-index/filesystem` against the Google Drive API. It handles path-to-ID resolution (Drive is ID-based, not path-based), shared drive support, recursive directory creation, and OAuth2 authentication with refresh token persistence.

Members do not interact with this package directly. The adapter handles backend operations when the `aifs_*` tools are called in exec mode.

## Features

- Personal Drive and Shared Drive support (`supportsAllDrives`)
- Path-to-ID resolution with caching for performance
- OAuth2 per-member authentication with automatic token refresh. When a refresh fails, `aifs_auth_status` returns `authenticated: false` with a `reason` naming the cause and a `detail` message (v2.11.5+): `expired` (invalid_grant / revoked — re-authenticate), `network_error` (DNS, timeout, unreachable), `tls_or_proxy_error` (certificate or proxy failure), `credential_write_failed` (the refreshed token could not be saved), or `refresh_failed` (anything else). Only `expired` means signing in again will help.
- A stale cached id that returns 404 on read is dropped, the path re-resolved, and the read retried once (v2.11.5+)
- `aifs_delete` on a Shared Drive falls back to trashing when permanent delete returns 403 or 404 (v2.11.5+)
- Recursive parent directory creation on write
- All 16 `aifs_*` tools supported (9 core + 5 access-control as of v2.2.0 / contract v2.0.0, + 2 batch ops as of v2.9.0)
- Revision-aware writes via `if_revision` parameter on `aifs_write` (v2.2.0+)
- `aifs_share` / `aifs_unshare` / `aifs_get_permissions` wrap Drive's Permissions API
- `aifs_search` wraps `files.list` with permission-aware enumeration
- `aifs_transfer_ownership` for personal Drive (returns NOT_IMPLEMENTED on Shared Drive — Drive ownership belongs to the drive itself)

## Connection Config

Set by the org admin during `create-org`:

| Field | Required | Description |
|---|---|---|
| `drive_id` | No | Google Shared Drive ID. Omit for personal Drive. |
| `root_folder_id` | No | Folder ID to use as filesystem root. Omit for Drive root. |
| `client_id` | Yes | OAuth 2.0 client ID from the org's Google Cloud project. |
| `client_secret` | Yes | OAuth 2.0 client secret from the org's Google Cloud project. |

## Credentials stay on the member's device

- The member's sign-in lives in `.agent-index/credentials/gdrive.json` on their own computer. Only this executor reads it, and only when it runs on that computer. Never copy, read, upload or stage that folder anywhere else, and never run `aifs-exec` with a member's credentials in a cloud container or on another machine. If the executor can't run in a session, stop (core CLAUDE.md § "Important Constraints" and § "Bootstrap Protocol"; bug `20261118-68dff8bf-143550-c1a2`).
- **Token refresh is locked.** A refresh runs under a credential lock (the same lock files as path locks, under `credentials/locks/`) and re-reads the store first, so two processes on the same computer don't both refresh and overwrite each other. It skips its own refresh only if another process saved a different, still-valid token; the same token on disk (for example one Google just rejected with a 401) is refreshed. Other credential writes are a locked read-merge-write: they keep the stored `refresh_token` and never replace a newer access token.
- **`NOT_AUTHENTICATED` with `reason: "expired"`** after a refresh means Google rejected the stored sign-in (`invalid_grant`: revoked, expired, or replaced). The message tells the member to sign in again on this computer (`@ai:member-bootstrap`); Google's own text stays in `detail`. Data operations report the same error when Google rejects the refresh that google-auth-library does silently inside the API call (a 400 `invalid_grant`), instead of a generic `BACKEND_ERROR`.
- **`reason: "credential_lock_busy"`** (with `needs_auth: false`) in `aifs_auth_status` means another agent-index process on this computer held the credential lock for the whole wait. It is not a sign-in or network problem: try again; don't sign in again.
- A silent renewal inside a data call is not locked; only saving its result is. Google doesn't replace the refresh token on renewal, so two renewals at once both succeed.
- **A busy or unreachable sign-in is not `expired`** (2.13.0). A failed renewal is classified by the shared library: `expired` only when Google rejected the stored sign-in (`invalid_grant`); `network_error` for DNS, timeouts, resets and a 5xx or 429 from Google's token endpoint; `tls_or_proxy_error`; `credential_write_failed`; `refresh_failed` for anything else. Only `expired` and `refresh_failed` set `needs_auth: true`. `aifs_auth_status` always reports `needs_auth` when not signed in, and adds `auth_reason` and `saved_identity` (the saved email), so a session carries on as that member instead of signing in again. With `AIFS_VERBOSE=1` a renewal prints `aifs: refresh: refresh_token returned: yes|no` (never the token).

## Signing in

`aifs_authenticate` (2.13.0, through the shared library's sign-in flow):

- **`start`** returns a Google sign-in link with PKCE (S256) and a random `state`. The verifier and the `state` are kept only in `{credential_store}/pending-auth.json`, the record of the sign-in in progress. A second `start` within 10 minutes returns the same link; `force: true` starts over. The redirect stays `http://localhost:3939/callback`, so the org's Google Cloud client needs no change.
- **In Cowork** (and CI or any sandbox) the member pastes the **whole** address from the browser's address bar (`http://localhost:3939/callback?state=...&code=...`) back as `auth_code` to `complete`. A bare code is refused (`whole_url_required`); an address from an earlier attempt or another computer is refused (`state_mismatch`) and the sign-in that is waiting is kept.
- **Elsewhere** (Claude Code on the member's own computer) `start` also starts a small listener on `127.0.0.1:3939` (this executor run with `--aifs-auth-listener`, detached) that catches the browser's reply, so nothing needs pasting (`status: awaiting_callback`); `complete` with no `auth_code` waits up to 20 seconds for it. The listener serves only its own sign-in, lives as long as the sign-in (10 minutes), and stops when it completes or is replaced. If port 3939 is held by something else, the sign-in falls back to the paste flow (`port_busy: true`). The in-process 5-minute callback server of 2.12.0 and earlier is gone, so an executor call never blocks waiting for the browser.
- The listener writes diagnostics to `{project_dir}/.agent-index/auth-listener.log`: start, bind, foreign replies, completion and exit. It never holds a code, verifier, state or token, and it lies outside the credential folder, so it may be read freely.
- Responses carry `member_message` (the wording to show the member) and `message` (what the agent does next).

## Guarded writes on Google Drive

Drive has no conditional upload, so a guarded write (`if_revision`, the revision from `aifs_stat`) is checked before **and after** the upload (2.13.0):

- **Before:** the file's head revision must equal `if_revision`, else `REVISION_CONFLICT` `stage: before_write`. A file deleted or moved to the trash since is `reason: file_missing`; it is never recreated.
- **After:** straight after the upload, Drive's revision history is read. If any other revision landed between the one checked and ours, every such revision is pinned (Keep forever), the last of them is downloaded and checked to be complete (its end marker and size), and, while the head is still ours, put back as the current version. The write reports `REVISION_CONFLICT` `stage: after_write` with `restored: true` (re-read, re-apply, retry), `restored: false` with `our_write_current: true` (your change is already in the file: **don't make it again**; the other version is in the file's version history) or `null` (read first; re-apply only if your change is missing), or `restored: "uncertain"` (another save slipped in during the restore; read the pinned versions named in `overwritten_revisions` and merge). When the history can't be read in time, the write succeeds with `guard_check: "unconfirmed"` and a warning on stderr; it is never reported as a conflict.
- **The window that remains:** between our upload and the restore (a second or two) a reader sees our version; if the process dies between the upload and the check the overwrite isn't reported (the other version stays in the history); Drive caps pinned revisions at 200 per file, and pins are never released automatically (clearing old ones is manual: Manage versions, Keep forever off; a failed pin is reported as `pin_error`, never fatal); an unguarded write is not checked at all.
- **Rewrites after a failed size or end-marker check** happen only while the head is still ours. If someone saved after us, our own revision is checked instead: complete is success with `superseded_by`; torn or unverifiable is `REVISION_CONFLICT` `stage: verify`, `our_write_current: null` (guarded) or `AIFS_WRITE_VERIFY_FAILED` `superseded_before_retry` / `unverifiable` (unguarded).
- **Trashed files:** a cached id found in the trash is dropped; an unguarded write then creates a fresh file, never updating the trashed one. A create under a cached parent folder that is in the trash re-creates the folder first.
- **No second file from a missed lookup:** a new file is created under a lock on its path, after a fresh look in the folder; the lock's released marker names the file just created (for 5 minutes), so the next writer on this computer adopts it by id even before Drive lists it. Lookups always take the oldest of two same-named items, so every computer converges on one. Two computers creating the same new file within Drive's listing lag can still make two; so can one computer, after the 5-minute marker window while Drive still doesn't list the file, or when a create fails ambiguously (a timeout or 5xx after Drive made the file). The write that sees both reports `DUPLICATE_FILE` (`ours`, `others`), and a write into a folder that already held same-named files goes to the oldest with `duplicates` in the result and a warning.
- **Overwriting with 0 bytes** now sends an empty upload (it used to be a metadata-only request, so the file kept its bytes).
- **A refused create** of a file or folder is `ACCESS_DENIED` "You don't have permission to create files in {folder}." with `folder` and `action: "create"`; a rate-limit 403 is retried once and then, like a quota 403, is `BACKEND_ERROR` with its `reason`. `aifs_write_batch` failure entries carry the error's fields; success entries carry `superseded_by`, `guard_check` and `duplicates`.
- **Test hooks (live tests only):** with `AIFS_TEST_HOOKS=1`, `AIFS_TEST_DELAY_BEFORE_UPLOAD_MS` (a positive integer, capped at 30 000) waits that long before the upload, and `AIFS_TEST_RESOLVE_MISS=1` forces one lookup miss. Either variable alone does nothing.

## Permission listings

`aifs_get_permissions` returns listing version 2 (`listing_version: 2`, shared library `permissions.js`): `visible: true` with one entry per access source, or `visible: false` with `reason` (`not_editor`: you can't edit the item, and only editors see its sharing; `backend_refused`: Drive refused the listing; `incomplete_listing`: no owner or editor user or group in it), `permissions: []` and what Drive did show under `partial_permissions`. `visible: false` means the sharing can't be seen, never that nobody has access. Entries carry `subject_type`, `backend_role` and `backend_role_name` (Manager, Content manager, Contributor, Commenter, Viewer on a Shared Drive; Owner, Editor, Commenter, Viewer on My Drive), `inherited` (`null` on My Drive, where Drive doesn't say), `inherited_from` (`/` for the Shared Drive itself), `inherited_from_id` and `inherited_via` (`shared_drive` or `folder`); domain grants are `domain:{domain}` (and can be unshared that way). The result carries `item_id`, `drive_id`, `parent` and `caller_can_edit`. A principal with two sources (an inherited reader grant and a direct writer grant) appears twice, once per source. Visibility is decided before `include_inherited: false` filters the entries.

## Argument checking, path cache, verbose output

- An argument a tool doesn't take is refused with `INVALID_ARGS`, naming it, a suggestion and the arguments the tool takes, before any configuration or network call (`src/tool-args.mjs`; the check is the shared library's).
- `{credential_store}/path-cache.json` is written only when it changed, belongs to one drive, and expires 30 minutes after its first save, however often it is updated.
- `AIFS_VERBOSE=1` prints each path-resolution step (cache hit, or the Drive list call with its time and result), folders found or created, the after-write check, lock waits over 100 ms, the org-map prefix for each path and a summary line, on stderr. Never a token or file content.

## Development

```bash
npm install              # Install dependencies
npm run build            # Build and verify adapter implementation
npm test                 # Run tests
```

The build process verifies that the adapter correctly implements the `BackendAdapter` interface and is compatible with the exec-mode `aifs_*` tools.

## Repository Structure

```
├── adapter.json            # Adapter metadata and connection schema
├── package.json            # Source dependencies and build scripts
├── scripts/
│   └── build.js            # Build and validation
├── src/
│   ├── index.js            # Entry point (MCP server)
│   ├── exec.mjs            # On-demand executor (and the sign-in listener)
│   ├── tool-args.mjs       # Argument tables for the argument check
│   ├── aifs-exec.sh        # Shell wrapper and --help
│   ├── test-fixtures/      # Stub Drive for tests (not bundled)
│   └── adapters/
│       └── gdrive.js       # BackendAdapter implementation
└── dist/
    └── adapter.js          # Compiled adapter
```

## License

Proprietary — Copyright (c) 2026 Agent Index Inc. All rights reserved. See [LICENSE](LICENSE) for details.
