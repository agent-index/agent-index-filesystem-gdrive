// tool-args.mjs — the arguments each tool takes (gdrive 2.13.0; core 4.3.0 technical design
// part E §3.11, §5). Replaces arg-warnings.mjs (CI-018 Phase 1, warn only): from 2.13.0 an
// argument a tool doesn't take is refused with INVALID_ARGS by the shared library's checkArgs,
// naming it, a suggestion and the arguments the tool takes (O25, CI-036).
//
// TOOL_ARGS must list every argument routeToolCall in exec.mjs reads for each tool.
// tool-args.test.js checks it against exec.mjs, so the two can't drift apart.

export const TOOL_ARGS = Object.freeze({
  aifs_read: ['path', 'encoding'],
  aifs_write: ['path', 'content', 'content_file', 'content_stdin', 'encoding', 'if_revision'],
  aifs_list: ['path', 'recursive'],
  aifs_exists: ['path'],
  aifs_stat: ['path', 'resolve_modified_by'],
  aifs_delete: ['path'],
  aifs_copy: ['source', 'destination'],
  aifs_auth_status: [],
  aifs_authenticate: ['action', 'auth_code', 'force'],
  aifs_share: ['path', 'subject', 'role', 'inherit'],
  aifs_unshare: ['path', 'subject'],
  aifs_get_permissions: ['path', 'include_inherited'],
  aifs_search: ['scope', 'name_contains', 'type', 'max_results'],
  aifs_transfer_ownership: ['path', 'new_owner'],
  aifs_write_batch: ['entries'],
  aifs_stat_batch: ['paths'],
});

// Keys an aifs_write_batch entry may carry (routeToolCall reads e.path, e.content,
// e.content_file, e.encoding). Entries never take content_stdin.
export const WRITE_BATCH_ENTRY_ARGS = Object.freeze(['path', 'content', 'content_file', 'encoding']);

// Arguments SPEC.md defines that this executor accepts but doesn't act on. gdrive acts on all of them.
export const CONTRACT_NOOP_ARGS = Object.freeze({});

// Arguments refused from 2.13.0 that an older core or collection version an org may still run
// sends (SD §5.3: warnings, not refusals, for one release). Survey 2026-12-08 (part E §5.5): none
// found. Each entry: tool -> [arg], with a comment naming the version that sends it. Remove all in
// NEXT_RELEASE.
export const WARN_ONLY_ARGS = Object.freeze({});

export const NEXT_RELEASE = 'gdrive 2.14.0';
