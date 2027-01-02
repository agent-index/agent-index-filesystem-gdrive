#!/usr/bin/env node

/**
 * aifs-exec — On-demand single-invocation executor for the AIFS filesystem.
 *
 * Instead of running a persistent MCP server that can crash between calls,
 * this script executes exactly one tool call per invocation and exits.
 * Claude calls it via bash:
 *
 *   node aifs-exec.bundle.js aifs_read '{"path":"/projects/foo/project.md"}'
 *
 * Caching strategy:
 *   - OAuth access tokens: cached to disk with expiry; most calls skip refresh
 *   - Path cache: persisted to disk between invocations so path→ID resolution
 *     carries across calls without re-walking the Drive tree
 *   - Adapter initialization: ~200ms cold start (read config + load credentials)
 *
 * This eliminates every failure mode of the server/bridge approach:
 *   - No long-running process to crash
 *   - No port conflicts
 *   - No health checks or process management
 *   - Individual call failures are immediate and visible
 */

import {
  initEnvironment,
  loadConfig,
  // CI-025 (shared library 2.3.0): org path resolution.
  resolveOrgMap,
  canonicalizeArgs,
  touchesMappedPrefix,
  isProtectedOrgPath,
  missingSegments,
  needsOrgMap,
  matchOrgPrefix,
  pathArgs,
  IDEMPOTENT_TOOLS,
  // Shared library 2.4.0, part A: the aifs_auth_status answer and the sign-in flow.
  authStatusResponse,
  startSignIn,
  completeSignIn,
  runAuthListener,
  LISTENER_FLAG,
  // Shared library 2.4.0, part E: argument check, path cache, trace, backstop, quiet output.
  checkArgs,
  loadPathCache,
  savePathCache,
  createTrace,
  responseForUnknownError,
  stripDebugFields as stripDebugFieldsLib,
} from '@agent-index/filesystem';
import { AifsError } from '@agent-index/filesystem/errors';
import { TOOL_ARGS, WRITE_BATCH_ENTRY_ARGS, WARN_ONLY_ARGS, NEXT_RELEASE } from './tool-args.mjs';
import { GoogleDriveAdapter } from './adapters/gdrive.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// The file the sign-in listener child runs (part A §2.6.3): this bundle when built, src/exec.mjs
// on the wrapper's fallback and in tests.
const LISTENER_ENTRY = fileURLToPath(import.meta.url);

// ─── Output & path helpers ────────────────────────────────────────────

/**
 * Default-quiet: strip debug/internal fields from tool responses before
 * handing them back to the caller. Opt in to the raw response with
 * AIFS_VERBOSE=1 or the --verbose flag.
 */
const VERBOSE = process.env.AIFS_VERBOSE === '1' || process.argv.includes('--verbose');

// 2.13.0: the filter lives in the shared library (exec-util.js) so writeBatch can use it too.
function stripDebugFields(value) {
  return stripDebugFieldsLib(value, { verbose: VERBOSE });
}

/**
 * Normalize logical AIFS paths so Windows callers don't trip on backslashes.
 * AIFS paths are always forward-slash / POSIX-style; we do NOT touch any
 * argument that doesn't look like a filesystem path.
 */
function normalizePathArgs(args) {
  // 2.13.0 (part E §3.10): never reshape a non-plain object ([] used to become {}).
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = { ...args };
  for (const key of ['path', 'source', 'destination', 'scope']) {
    if (typeof out[key] === 'string') {
      out[key] = out[key].replace(/\\/g, '/');
    }
  }
  if (Array.isArray(out.entries)) {
    out.entries = out.entries.map((e) => (e && typeof e.path === 'string' ? { ...e, path: e.path.replace(/\\/g, '/') } : e));
  }
  if (Array.isArray(out.paths)) {
    out.paths = out.paths.map((p) => (typeof p === 'string' ? p.replace(/\\/g, '/') : p));
  }
  return out;
}

// ─── Path Cache Persistence ───────────────────────────────────────────
//
// 2.13.0 (part E §2.3, §3.10): loadPathCache / savePathCache come from the shared library. The
// cache is scoped to connection.drive_id, lives 30 minutes from its first save, and is written
// only when it changed.

// ─── Tool Routing ─────────────────────────────────────────────────────

/**
 * Validate that all named args are present on the input object. Throws
 * an INVALID_ARGS AifsError listing whichever fields are missing so the
 * caller sees a clear message instead of a downstream `Cannot read
 * properties of undefined` crash.
 *
 * `required` entries can be either a plain field name (must be defined
 * and non-null) or `[name, 'path']` to additionally enforce non-empty
 * string semantics for path-like fields. Content fields permit empty
 * strings because writing an empty file is a legal operation.
 */
function requireArgs(toolName, args, required) {
  const missing = [];
  for (const entry of required) {
    const [key, kind] = Array.isArray(entry) ? entry : [entry, null];
    const v = args[key];
    if (v === undefined || v === null) {
      missing.push(key);
      continue;
    }
    if (kind === 'path' && (typeof v !== 'string' || v === '')) {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new AifsError(
      'INVALID_ARGS',
      `${toolName}: missing or empty required argument(s): ${missing.join(', ')}`,
      { tool: toolName, missing }
    );
  }
}

async function routeToolCall(adapter, toolName, args, ctx = {}) {
  switch (toolName) {
    case 'aifs_read':
      requireArgs(toolName, args, [['path', 'path']]);
      return adapter.read(args.path, { encoding: args.encoding });

    case 'aifs_write': {
      // content may arrive three ways (2.6.0 — closes bug 20260608-…-clicap;
      // the single-CLI-arg path caps payloads at ~128KB):
      //   1. `content` (string arg) — the classic path, fine for small writes
      //   2. `content_file` (local filesystem path) — the executor reads the
      //      raw payload bytes from that file; no CLI-arg size limit
      //   3. `content_stdin: true` — the executor reads the payload from stdin
      // With `encoding: "base64"`, content_file/stdin payloads are treated as
      // RAW BINARY and base64-encoded here; a `content` string is assumed to
      // already be base64 text (unchanged from 2.5.x).
      requireArgs(toolName, args, [['path', 'path']]);
      let content = args.content;
      if (content === undefined || content === null) {
        if (typeof args.content_file === 'string' && args.content_file.length > 0) {
          const payload = await readFile(args.content_file);
          content = args.encoding === 'base64'
            ? payload.toString('base64')
            : payload.toString('utf-8');
        } else if (args.content_stdin === true) {
          const chunks = [];
          for await (const chunk of process.stdin) chunks.push(chunk);
          const payload = Buffer.concat(chunks);
          content = args.encoding === 'base64'
            ? payload.toString('base64')
            : payload.toString('utf-8');
        } else {
          requireArgs(toolName, args, ['content']); // canonical missing-arg error
        }
      }

      // Honour the optional `encoding` field. When encoding is "base64",
      // prepend the "base64:" sentinel that the adapter's write() method
      // looks for so the payload is decoded to binary bytes before upload.
      // Without this, base64 text gets stored as-is and the resulting
      // Drive file is an ASCII blob instead of the intended binary.
      if (args.encoding === 'base64' && !content.startsWith('base64:')) {
        content = 'base64:' + content;
      }

      // v2.0: pass through if_revision for safe concurrent edits to
      // shared state files. When supplied, the adapter rejects the
      // write with REVISION_CONFLICT if the file's current revision
      // differs — caller re-reads, re-applies, and retries.
      const writeOptions = {};
      if (typeof args.if_revision === 'string' && args.if_revision.length > 0) {
        writeOptions.ifRevision = args.if_revision;
      }

      const res = await adapter.write(args.path, content, writeOptions);
      // 2.13.0 (part E §3.1, §3.5): optional success fields pass through.
      return {
        success: true,
        path: args.path,
        revision: res?.revision ?? null,
        ...(res?.superseded_by ? { superseded_by: res.superseded_by } : {}),
        ...(res?.guard_check ? { guard_check: res.guard_check } : {}),
        ...(res?.duplicates ? { duplicates: res.duplicates } : {}),
      };
    }

    case 'aifs_list': {
      requireArgs(toolName, args, [['path', 'path']]);
      const entries = await adapter.list(args.path, args.recursive ?? false);
      return { entries };
    }

    case 'aifs_exists':
      requireArgs(toolName, args, [['path', 'path']]);
      return adapter.exists(args.path);

    case 'aifs_stat':
      requireArgs(toolName, args, [['path', 'path']]);
      return adapter.stat(args.path, { resolveSaver: args.resolve_modified_by === true });

    case 'aifs_delete': {
      requireArgs(toolName, args, [['path', 'path']]);
      await adapter.delete(args.path);
      return { success: true };
    }

    case 'aifs_copy': {
      requireArgs(toolName, args, [['source', 'path'], ['destination', 'path']]);
      await adapter.copy(args.source, args.destination);
      return { success: true };
    }

    case 'aifs_auth_status': {
      // CI-025 (§5) + 2.13.0 (part A §2.2, §3.4): the shared library composes the answer
      // (bootstrap state from local files only, auth_reason, saved_identity), the same on
      // both adapters.
      return authStatusResponse({
        status: await adapter.getAuthStatus(),
        credentialStore: ctx.credentialStore,
        configPath: process.env.AIFS_CONFIG_PATH,
      });
    }

    case 'aifs_authenticate': {
      // pkcerestart + memberauthbootstrap: an auth_code without action:"complete" is a complete.
      // 2.13.0 (part A §2.6, §3.4): the shared library runs the sign-in (PKCE and state, the
      // whole-address rule, reuse of the waiting sign-in, the local listener outside Cowork).
      const action = args.action || (args.auth_code ? 'complete' : 'start');
      if (action === 'start') {
        return startSignIn({
          adapter,
          credentialStore: ctx.credentialStore,
          force: !!args.force,
          listenerEntry: LISTENER_ENTRY,
        });
      } else if (action === 'complete') {
        return completeSignIn({
          adapter,
          credentialStore: ctx.credentialStore,
          auth_code: args.auth_code,
        });
      }
      throw new AifsError('INVALID_ARGS', `Unknown auth action: ${action}`, {
        tool: toolName,
        valid_actions: ['start', 'complete'],
      });
    }


    // ─── v2.0 access-control ops (incremental rollout) ──────────────

    case 'aifs_share': {
      requireArgs(toolName, args, [['path', 'path'], 'subject', 'role']);
      const options = {};
      if (Object.prototype.hasOwnProperty.call(args, 'inherit')) {
        options.inherit = args.inherit;
      }
      return adapter.share(args.path, args.subject, args.role, options);
    }

    case 'aifs_unshare': {
      requireArgs(toolName, args, [['path', 'path'], 'subject']);
      return adapter.unshare(args.path, args.subject);
    }

    case 'aifs_get_permissions': {
      requireArgs(toolName, args, [['path', 'path']]);
      const options = {};
      if (Object.prototype.hasOwnProperty.call(args, 'include_inherited')) {
        options.includeInherited = args.include_inherited;
      }
      return adapter.getPermissions(args.path, options);
    }

    case 'aifs_search': {
      requireArgs(toolName, args, ['scope']);
      return adapter.search({
        scope: args.scope,
        type: args.type,
        nameContains: args.name_contains,
        maxResults: args.max_results,
      });
    }

    case 'aifs_transfer_ownership': {
      requireArgs(toolName, args, [['path', 'path'], 'new_owner']);
      return adapter.transferOwnership(args.path, args.new_owner);
    }

    // ─── Batch ops (bulkuploadserial) — many files in ONE process ──────
    case 'aifs_write_batch': {
      requireArgs(toolName, args, ['entries']);
      if (!Array.isArray(args.entries) || args.entries.length === 0) {
        throw new AifsError('INVALID_ARGS', `${toolName}: 'entries' must be a non-empty array of {path, content|content_file}`, { tool: toolName });
      }
      // Resolve each entry's content one of two ways: an inline `content`
      // string or a `content_file` local path, either optionally base64
      // (`encoding`). Unlike aifs_write, entries do not accept
      // `content_stdin`: stdin is one stream and cannot carry many entries.
      const resolved = [];
      for (let i = 0; i < args.entries.length; i++) {
        const e = args.entries[i];
        if (!e || typeof e.path !== 'string' || e.path === '') {
          throw new AifsError('INVALID_ARGS', `${toolName}: entries[${i}] is missing a 'path'`, { tool: toolName, index: i });
        }
        let content = e.content;
        if (content === undefined || content === null) {
          if (typeof e.content_file === 'string' && e.content_file.length > 0) {
            const payload = await readFile(e.content_file);
            content = e.encoding === 'base64' ? payload.toString('base64') : payload.toString('utf-8');
          } else {
            throw new AifsError('INVALID_ARGS', `${toolName}: entries[${i}] ('${e.path}') has neither 'content' nor 'content_file'`, { tool: toolName, index: i });
          }
        }
        if (e.encoding === 'base64' && !content.startsWith('base64:')) content = 'base64:' + content;
        resolved.push({ path: e.path.replace(/\\/g, '/'), content });
      }
      return adapter.writeBatch(resolved);
    }

    case 'aifs_stat_batch': {
      requireArgs(toolName, args, ['paths']);
      if (!Array.isArray(args.paths) || args.paths.length === 0) {
        throw new AifsError('INVALID_ARGS', `${toolName}: 'paths' must be a non-empty array`, { tool: toolName });
      }
      const paths = args.paths.map(p => (typeof p === 'string' ? p.replace(/\\/g, '/') : p));
      return adapter.statBatch(paths);
    }

    default:
      throw new AifsError('UNKNOWN_TOOL', `Unknown tool: ${toolName}`, { tool: toolName });
  }
}

// ─── Listener mode (part A §2.6.6, §3.4–§3.5) ─────────────────────────

/**
 * `aifs-exec --aifs-auth-listener`: the detached sign-in listener the start of a sign-in spawns
 * outside Cowork. It reads the pending sign-in from the credential folder (nothing secret on the
 * command line or in the environment) and exits when the sign-in completes, is replaced or
 * expires. Never reaches the argument check or the org map.
 */
async function runListenerMode() {
  let code = 0;
  try {
    initEnvironment();
    const config = await loadConfig();
    if (config.backend !== 'gdrive') process.exit(0);
    const adapter = new GoogleDriveAdapter();
    await adapter.initialize(config.connection, config.auth.credentialStore);
    await runAuthListener({ adapter, credentialStore: config.auth.credentialStore });
  } catch {
    code = 1;
  }
  process.exit(code);
}

// ─── Help ─────────────────────────────────────────────────────────────

function printHelp() {
  console.log(JSON.stringify({
    usage: 'aifs-exec <tool_name> [json_args]',
    tools: [
      'aifs_read', 'aifs_write', 'aifs_list', 'aifs_exists',
      'aifs_stat', 'aifs_delete', 'aifs_copy',
      'aifs_auth_status', 'aifs_authenticate',
      // v2.0 ops (incremental rollout)
      'aifs_share',
      'aifs_unshare',
      'aifs_get_permissions',
      'aifs_search',
      'aifs_transfer_ownership',
      // batch ops (bulkuploadserial)
      'aifs_write_batch',
      'aifs_stat_batch',
    ],
    // Argument signatures, kept in step with routeToolCall above and tool-args.mjs.
    // "?" = optional. An argument the tool doesn't take is refused with INVALID_ARGS, naming it and the arguments the tool takes.
    arguments: {
      aifs_read: '{path, encoding?: "base64"}',
      aifs_write: '{path, content | content_file | content_stdin, encoding?, if_revision?}',
      aifs_list: '{path, recursive?}',
      aifs_exists: '{path}',
      aifs_stat: '{path, resolve_modified_by?}',
      aifs_delete: '{path}',
      aifs_copy: '{source, destination}',
      aifs_auth_status: '{}',
      aifs_authenticate: '{action?: "start"|"complete", auth_code?, force?}',
      aifs_share: '{path, subject, role, inherit?}',
      aifs_unshare: '{path, subject}',
      aifs_get_permissions: '{path, include_inherited?}',
      aifs_search: '{scope, name_contains?, type?: "file"|"folder"|"any", max_results?}',
      aifs_transfer_ownership: '{path, new_owner}',
      aifs_write_batch: '{entries: [{path, content | content_file, encoding?}]}',
      aifs_stat_batch: '{paths: [...]}',
    },
    notes: [
      'An argument a tool doesn\'t take is refused (INVALID_ARGS); the error names it, suggests the right one and lists the arguments the tool takes.',
      'aifs_write: give exactly one of content, content_file, content_stdin. Inline content is bounded by the OS argument limit (~128 KiB); content_file and content_stdin have no size limit. If more than one is given, content wins, then content_file, then content_stdin (a warning on stderr names the ones ignored).',
      'encoding "base64" on aifs_write: a content_file / content_stdin payload is the raw bytes themselves; the executor encodes them. Don\'t put base64 text in the file (it would be stored as that text). An inline content string must itself be base64.',
      'aifs_read encoding "base64": always returns base64: followed by the base64 of the bytes, printed as is (not JSON); without it, text files come back as text and binary files in the base64: form.',
      'if_revision: revision from aifs_stat; the write fails with REVISION_CONFLICT if the file has changed since. On Google Drive the adapter also checks afterwards; if another write landed between its check and its upload, it puts that version back and reports REVISION_CONFLICT (stage after_write, restored true/false). guard_check: "unconfirmed" on a successful write means the after-check couldn\'t read the version history in time.',
      'aifs_get_permissions returns listing_version 2: visible false means you can\'t see the item\'s sharing (not that nobody has access); entries carry backend_role, inherited, inherited_from_id.',
      'aifs_search: without name_contains nothing is filtered — an arbitrary, unordered page of up to max_results (default 100, max 1000) items under scope.',
      'Org locations are addressed by plain path on every backend: /org-config.json, /members-registry.json, /shared/..., /{collection}/... The executor finds them from org-config (2.12.0). id: addresses still work and pass through unchanged.',
      'aifs_authenticate start: in Cowork, returns a link and expects the whole redirected address back; elsewhere, also starts a sign-in listener on this computer (status awaiting_callback) so nothing needs pasting. A second start within 10 minutes returns the same link; force:true starts over. complete: auth_code must be the whole address from the browser\'s address bar (it carries code and state); a bare code is refused. With no auth_code it waits up to 20 s for the listener.',
      'aifs_auth_status: includes bootstrap (ready | needs_auth | needs_setup) and member_hash, from local state, plus needs_auth, auth_reason (busy or unreachable sign-in: carry on, don\'t sign in) and saved_identity. needs_setup means no member workspace on this install; when the signed-in Google account is not the agent-index email, identity_match is false and member_hash is the only local workspace (null if there are several: resolve from the member\'s agent-index email).',
      'aifs_delete refuses an org root itself (the shared root, a collection folder, org-config, the registry): PROTECTED_ORG_PATH.',
      'AIFS_VERBOSE=1 prints each path-resolution step (cache hit or miss, org-map prefix, Drive list calls) with timings on stderr.',
    ],
    examples: [
      'aifs-exec aifs_read \'{"path":"/projects/foo/project.md"}\'',
      'aifs-exec aifs_list \'{"path":"/shared/projects"}\'',
      'aifs-exec aifs_write \'{"path":"/shared/foo/big.json","content_file":"/tmp/big.json"}\'',
      'aifs-exec aifs_search \'{"scope":"/shared","name_contains":"proposal","type":"file"}\'',
      'aifs-exec aifs_auth_status',
    ],
  }, null, 2));
}

// ─── Main ─────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);

  // Usage: aifs-exec.mjs <tool_name> [json_args]
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    process.exit(0);
  }

  // Part A §3.4: listener mode, before any argument work.
  if (args[0] === LISTENER_FLAG) {
    await runListenerMode();
    return;
  }

  const toolName = args[0];
  let toolArgs = {};

  if (args[1] && !args[1].startsWith('--')) {
    try {
      toolArgs = JSON.parse(args[1]);
    } catch (err) {
      console.log(JSON.stringify({
        error: 'INVALID_ARGS',
        message: `Failed to parse JSON arguments: ${err.message}`,
        input_preview: args[1].slice(0, 120),
      }));
      process.exit(1);
    }
  }

  // 2.13.0 (part E §3.10, §5.3; O25, E8): refuse an argument the tool doesn't take, on the parsed
  // value (before normalizePathArgs) and before configuration, sign-in or any network call, so
  // the answer is the same signed in or out. stdout stays the tool's output; warnings go to stderr.
  const chk = checkArgs(toolName, toolArgs, {
    toolArgs: TOOL_ARGS,
    batchEntryArgs: WRITE_BATCH_ENTRY_ARGS,
    warnOnly: WARN_ONLY_ARGS,
    nextRelease: NEXT_RELEASE,
  });
  for (const w of chk.warnings || []) {
    try { process.stderr.write(`aifs-exec: warning: ${w}\n`); } catch { /* best effort */ }
  }
  // The library's check never breaks a call: on an internal fault it returns no error and says
  // why it was skipped, and the call runs as before.
  if (chk.skipped) {
    try { process.stderr.write(`aifs-exec: warning: argument check skipped (${chk.skipped})\n`); } catch { /* best effort */ }
  }
  if (chk.error) {
    console.log(JSON.stringify({ error: chk.error.code, message: chk.error.message, ...chk.error.details }, null, 2));
    process.exit(1);
  }

  // Cross-platform: callers on Windows will occasionally pass backslashed
  // paths. Normalize before handing off to the adapter so the user sees
  // "PATH_NOT_FOUND" instead of a silent miss through the path cache.
  toolArgs = normalizePathArgs(toolArgs);

  // Initialize environment (proxy/TLS)
  initEnvironment();

  // Load config
  let config;
  try {
    config = await loadConfig();
  } catch (err) {
    console.log(JSON.stringify({
      error: 'CONFIG_ERROR',
      message: err.message,
    }));
    process.exit(1);
  }

  if (config.backend !== 'gdrive') {
    console.log(JSON.stringify({
      error: 'CONFIG_ERROR',
      message: `This package only supports "gdrive" backend. Config specifies "${config.backend}".`,
    }));
    process.exit(1);
  }

  // Initialize adapter
  const adapter = new GoogleDriveAdapter();

  try {
    await adapter.initialize(config.connection, config.auth.credentialStore);
  } catch (err) {
    console.log(JSON.stringify({
      error: 'INIT_ERROR',
      message: `Adapter initialization failed: ${err.message}`,
    }));
    process.exit(1);
  }

  // Verbose trace (part E §3.9): path-resolution steps and backend calls, with timings, on stderr.
  const trace = createTrace({ enabled: VERBOSE });
  adapter.setTrace(trace);

  // Load the persisted path cache (part E §2.3): a PathCache that knows whether it changed. The
  // root entry initialize() seeded from the config is added without marking the cache changed.
  const credentialStore = config.auth.credentialStore;
  const driveId = config.connection?.drive_id;
  const cacheScope = driveId || null;
  const loadedCache = await loadPathCache(credentialStore, { scope: cacheScope });
  for (const [path, entry] of adapter.pathCache) {
    if (!loadedCache.has(path)) Map.prototype.set.call(loadedCache, path, entry);
  }
  adapter.pathCache = loadedCache;

  // CI-025 (technical design §2-§3): org path resolution. Build or load the org
  // map from org-config and seed the adapter, so plain org paths resolve without
  // walking the drive root. resolveOrgMap NEVER throws; with no map the call
  // runs exactly as before 2.12.0.
  const warn = (m) => { try { process.stderr.write(m + '\n'); } catch { /* ignore */ } };
  let orgMap = null;
  let orgMapReason = null;
  if (needsOrgMap(toolName, toolArgs)) {
    try {
      const ctx = { config, adapter, credentialStore, warn };
      let r = await resolveOrgMap(ctx);
      orgMap = r.map;
      if (VERBOSE && orgMap) warn(`aifs: org map: ${r.rebuilt ? 'built from org-config' + (r.persist === false ? ' (not saved: a check failed transiently)' : ' and saved') : 'from the saved file'} (${Object.keys(orgMap.prefixes || {}).length} prefixes)`);
      if (!orgMap) {
        orgMapReason = r.reason;
        warn(`aifs: org map unavailable (${r.reason}); paths resolved without it`);
      } else {
        for (const seg of missingSegments(orgMap, toolName, toolArgs)) {
          r = await resolveOrgMap({ ...ctx, mode: 'missing-prefix', segment: seg });
          if (r.map) orgMap = r.map;
          if (VERBOSE && r.rebuilt && orgMap) warn(`aifs: org map: rebuilt for /${seg} (org-config changed)${r.persist === false ? ', not saved' : ' and saved'} (${Object.keys(orgMap.prefixes || {}).length} prefixes)`);
        }
        toolArgs = canonicalizeArgs(orgMap, toolName, toolArgs);
        adapter.seedOrgPrefixes(orgMap.prefixes);
        if (trace.enabled) {
          for (const p of pathArgs(toolName, toolArgs)) {
            const m = matchOrgPrefix(orgMap, p);
            trace(m ? `org map: ${p} -> prefix ${m.prefix} (id ${m.id})` : `org map: ${p} -> no org prefix`);
          }
        }
      }
    } catch (err) {
      // Never let org path resolution fail a call (technical design §2.5).
      orgMap = null;
      orgMapReason = `org_map_error:${err?.message || 'error'}`;
      warn(`aifs: org map unavailable (${orgMapReason}); paths resolved without it`);
    }
  }

  // Execute the tool call
  let exitCode = 0;
  try {
    if (toolName === 'aifs_delete' && orgMap && isProtectedOrgPath(orgMap, toolArgs?.path)) {
      throw new AifsError('PROTECTED_ORG_PATH',
        `aifs_delete refused: "${toolArgs.path}" is an org root (the shared root, a collection folder, org-config or the members registry).`,
        { path: toolArgs.path });
    }
    let result;
    try {
      result = await routeToolCall(adapter, toolName, toolArgs, { credentialStore });
    } catch (err) {
      // §2.4 rule 3: a not-found under a mapped prefix on an idempotent call —
      // if org-config changed (a collection reinstalled, resource_ids back-filled),
      // rebuild the map, re-seed and retry once. Otherwise report as is.
      const notFound = err?.code === 'FILE_NOT_FOUND' || err?.code === 'PATH_NOT_FOUND';
      if (!(orgMap && notFound && IDEMPOTENT_TOOLS.has(toolName) && touchesMappedPrefix(orgMap, toolName, toolArgs))) throw err;
      const r = await resolveOrgMap({ config, adapter, credentialStore, mode: 'not-found', warn });
      if (!r.rebuilt || !r.map) throw err;
      orgMap = r.map;
      adapter.seedOrgPrefixes(orgMap.prefixes);
      result = await routeToolCall(adapter, toolName, toolArgs, { credentialStore });
    }
    const stripped = typeof result === 'string' ? result : stripDebugFields(result);
    if (typeof stripped === 'string') {
      // F4 (2.6.0, bug 20260604-…-2837): file content is emitted byte-exact.
      // console.log appended a trailing newline to every aifs_read result,
      // poisoning hash/diff comparisons fleet-wide. JSON results below keep
      // console.log — a trailing newline on structured output is harmless.
      process.stdout.write(stripped);
    } else {
      console.log(JSON.stringify(stripped, null, 2));
    }
  } catch (err) {
    exitCode = 1;
    if (err instanceof AifsError) {
      const resp = stripDebugFields(err.toResponse());
      // §2.5: a call that ran without the org map and still failed says why the map was missing.
      if (orgMapReason && resp && typeof resp === 'object') resp.org_map = orgMapReason;
      console.log(JSON.stringify(resp, null, 2));
    } else {
      // 2.13.0 (part E §3.7, C2 #18): a raw backend error becomes the standard response (a
      // permission 403 is ACCESS_DENIED, a rate or quota 403 BACKEND_ERROR with its reason),
      // naming whichever path the caller passed.
      const attemptedPath = toolArgs?.path || toolArgs?.source || toolArgs?.destination;
      console.log(JSON.stringify(responseForUnknownError(err, attemptedPath), null, 2));
    }
  } finally {
    // Persist the path cache, even on error (partial resolution results are still valuable for
    // the next call), but only when it changed (part E §2.3).
    await savePathCache(credentialStore, adapter.pathCache, { scope: cacheScope });
    trace.summary(toolName);
  }
  if (exitCode) process.exit(exitCode);
}

main();
