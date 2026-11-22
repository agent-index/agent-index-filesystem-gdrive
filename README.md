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
│   ├── index.js            # Entry point
│   └── adapters/
│       └── gdrive.js       # BackendAdapter implementation
└── dist/
    └── adapter.js          # Compiled adapter
```

## License

Proprietary — Copyright (c) 2026 Agent Index Inc. All rights reserved. See [LICENSE](LICENSE) for details.
