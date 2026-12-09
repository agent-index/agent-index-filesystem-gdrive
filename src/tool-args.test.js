// 2.13.0 (core 4.3.0 part E §3.11, §5; replaces arg-warnings.test.js): the executor's
// argument tables, checked through the shared library's checkArgs. An argument a tool
// doesn't take is refused; content-source duplicates stay warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { checkArgs } from '@agent-index/filesystem';
import { TOOL_ARGS, WRITE_BATCH_ENTRY_ARGS, CONTRACT_NOOP_ARGS, WARN_ONLY_ARGS, NEXT_RELEASE } from './tool-args.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const check = (tool, args, warnOnly = WARN_ONLY_ARGS) => checkArgs(tool, args, {
  toolArgs: TOOL_ARGS, batchEntryArgs: WRITE_BATCH_ENTRY_ARGS, warnOnly, nextRelease: NEXT_RELEASE,
});
const clean = (tool, args) => { const r = check(tool, args); assert.equal(r.error, null, `${tool} ${JSON.stringify(args)}`); assert.deepEqual(r.warnings, []); };

test('clean calls pass with no warning', () => {
  clean('aifs_read', { path: '/a' });
  clean('aifs_read', { path: '/a', encoding: 'base64' });
  clean('aifs_write', { path: '/a', content: 'x', if_revision: 'r' });
  clean('aifs_write', { path: '/a', content_file: '/tmp/f', encoding: 'base64' });
  clean('aifs_search', { scope: '/shared', name_contains: 'p', type: 'file', max_results: 5 });
  clean('aifs_share', { path: '/a', subject: 'x@y.com', role: 'reader', inherit: false });
  clean('aifs_get_permissions', { path: '/a', include_inherited: false });
  clean('aifs_auth_status', {});
  clean('aifs_authenticate', { action: 'complete', auth_code: 'http://localhost:3939/callback?code=c&state=s' });
  clean('aifs_write_batch', { entries: [{ path: '/a', content: 'x' }, { path: '/b', content_file: '/f', encoding: 'base64' }] });
  clean('aifs_stat_batch', { paths: ['/a', '/b'] });
});

test('the f989 case: aifs_search with "query" is refused, suggesting name_contains', () => {
  const r = check('aifs_search', { scope: '/shared', query: 'proposal' });
  assert.equal(r.error.code, 'INVALID_ARGS');
  assert.equal(r.error.message, 'aifs_search doesn\'t take `query` (did you mean `name_contains`?). It takes: scope, name_contains, type, max_results.');
  assert.deepEqual(r.error.details.suggestions, { query: 'name_contains' });
  assert.deepEqual(r.error.details.unknown, ['query']);
  assert.equal(r.error.details.tool, 'aifs_search');
});

test('aifs_read {pth} is refused with path suggested; several unknown keys named together', () => {
  assert.equal(check('aifs_read', { pth: '/x' }).error.message, 'aifs_read doesn\'t take `pth` (did you mean `path`?). It takes: path, encoding.');
  const r = check('aifs_list', { path: '/a', recurse: true, depth: 2 });
  assert.deepEqual(r.error.details.unknown, ['recurse', 'depth']);
  assert.match(r.error.message, /`recursive` for `recurse`/);
});

test('a tool with no arguments; arguments that are not an object', () => {
  assert.match(check('aifs_auth_status', { verbose: true }).error.message, /doesn't take any arguments; it got `verbose`/);
  assert.match(check('aifs_read', []).error.message, /must be a JSON object, got an array/);
  assert.match(check('aifs_read', 'x').error.message, /got a string/);
  assert.match(check('aifs_read', null).error.message, /got null/);
});

test('aifs_write: more than one content source is still only a warning naming the one used', () => {
  const r = check('aifs_write', { path: '/a', content: 'x', content_file: '/f' });
  assert.equal(r.error, null);
  assert.match(r.warnings[0], /more than one content source given \(content, content_file\); used content, ignored content_file/);
  assert.match(check('aifs_write', { path: '/a', content: '', content_file: '/f', content_stdin: true }).warnings[0],
    /used content, ignored content_file, content_stdin/); // an empty string is still content
  assert.deepEqual(check('aifs_write', { path: '/a', content: 'x', content_file: '' }).warnings, []);
});

test('aifs_write_batch: an unknown entry key is refused with its index; both content sources warn', () => {
  const r = check('aifs_write_batch', { entries: [{ path: '/a', content: 'x' }, { path: '/b', content: 'y', if_revision: 'r1' }] });
  assert.equal(r.error.details.index, 1);
  assert.match(r.error.message, /^aifs_write_batch entries\[1\] doesn't take `if_revision`/);
  const w = check('aifs_write_batch', { entries: [{ path: '/b', content: 'y', content_file: '/f' }] });
  assert.equal(w.error, null);
  assert.match(w.warnings[0], /entries\[0\] has both content and content_file; used content/);
});

test('gdrive acts on every contract argument: CONTRACT_NOOP_ARGS is empty; OneDrive-only tools are unknown here', () => {
  assert.deepEqual(CONTRACT_NOOP_ARGS, {});
  assert.equal(Object.hasOwn(TOOL_ARGS, 'aifs_resolve_site'), false);
  assert.equal(Object.hasOwn(TOOL_ARGS, 'aifs_resolve_identity'), false);
});

test('warn-only arguments warn (naming the next release) instead of being refused', () => {
  const r = check('aifs_list', { path: '/a', recurse: true }, { aifs_list: ['recurse'] });
  assert.equal(r.error, null);
  assert.match(r.warnings[0], /aifs_list: ignored unknown argument "recurse".*From gdrive 2\.14\.0 this argument is refused\./);
});

test('WARN_ONLY_ARGS ships empty; any entry names a known tool and an argument it does not take', () => {
  assert.equal(NEXT_RELEASE, 'gdrive 2.14.0');
  for (const [tool, args] of Object.entries(WARN_ONLY_ARGS)) {
    assert.ok(Object.hasOwn(TOOL_ARGS, tool), tool);
    for (const a of args) assert.ok(!TOOL_ARGS[tool].includes(a), `${tool}.${a}`);
  }
  assert.deepEqual(WARN_ONLY_ARGS, {});
});

test('unknown tools and Object.prototype names get no result (the executor\'s UNKNOWN_TOOL stands)', () => {
  for (const name of ['aifs_nope', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.deepEqual(check(name, { x: 1 }), { error: null, warnings: [] }, name);
  }
});

test('TOOL_ARGS matches what routeToolCall in exec.mjs actually reads', () => {
  const src = readFileSync(join(here, 'exec.mjs'), 'utf8');
  const start = src.search(/function\s+routeToolCall\s*\(/);
  const body = src.slice(start, start + src.slice(start).search(/\n\}\s*\n/));
  const labels = [...body.matchAll(/case\s+['"](aifs_[a-z0-9_]+)['"]\s*:/g)];
  const end = body.search(/\bdefault\s*:/);
  const read = {};
  let pending = [];
  labels.forEach((m, i) => {
    const seg = body.slice(m.index + m[0].length, i + 1 < labels.length ? labels[i + 1].index : end);
    pending.push(m[1]);
    if (!seg.trim()) return;
    const args = new Set([...seg.matchAll(/\bargs\??\.([A-Za-z_]\w*)/g)].map((x) => x[1]));
    for (const x of seg.matchAll(/hasOwnProperty\.call\(\s*args\s*,\s*['"](\w+)['"]/g)) args.add(x[1]);
    for (const t of pending) read[t] = args;
    pending = [];
  });
  assert.deepEqual(Object.keys(TOOL_ARGS).sort(), Object.keys(read).sort(), 'TOOL_ARGS and routeToolCall cover different tools');
  for (const [tool, args] of Object.entries(read)) {
    const expected = new Set([...args, ...(CONTRACT_NOOP_ARGS[tool] || [])]);
    assert.deepEqual([...TOOL_ARGS[tool]].sort(), [...expected].sort(), `${tool}: TOOL_ARGS differs from the arguments routeToolCall reads`);
  }
  const batch = body.slice(body.indexOf("case 'aifs_write_batch'"), body.indexOf("case 'aifs_stat_batch'"));
  const entryKeys = new Set([...batch.matchAll(/\be\.([A-Za-z_]\w*)/g)].map((x) => x[1]));
  assert.deepEqual([...WRITE_BATCH_ENTRY_ARGS].sort(), [...entryKeys].sort(), 'WRITE_BATCH_ENTRY_ARGS differs from the entry keys routeToolCall reads');
});
