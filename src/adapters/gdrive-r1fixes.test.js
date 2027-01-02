// core 4.3.0 round-1 fixes (03h): listing an id-anchored folder the caller can't see (finding 175)
// and who last saved an item (03h D2, finding 178).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveAdapter } from './gdrive.js';

function adapter({ get, list, perms, connection }) {
  const a = new GoogleDriveAdapter();
  a.connection = connection || {}; // default My Drive shape: no drive_id branches
  a._ensureAuth = () => {};
  a._resolvePathToId = async (p) => (p.startsWith('id:') ? p.slice(3).split('/').pop() : 'X');
  const calls = { get: [], list: 0, perms: [], refresh: 0 };
  a._withAutoRefresh = async (fn) => { calls.refresh++; return fn(); };
  a._sleep = async () => {};
  a.drive = {
    files: {
      get: async (params) => { calls.get.push(params); return get(params); },
      list: async (params) => { calls.list++; return list(params); },
    },
    permissions: {
      list: async (params) => { calls.perms.push(params); if (!perms) throw new Error('no perms mock'); return perms(params); },
    },
  };
  return { a, calls };
}
const notFound = () => { const e = new Error('File not found'); e.code = 404; throw e; };

test('F175a: an id anchor the caller can\'t see is FILE_NOT_FOUND, not an empty list', async () => {
  const { a, calls } = adapter({ get: notFound, list: async () => ({ data: { files: [] } }) });
  await assert.rejects(() => a.list('id:HIDDEN'), (e) => e.code === 'FILE_NOT_FOUND');
  assert.equal(calls.list, 0, 'nothing listed');
});

test('F175a: a trashed anchor is FILE_NOT_FOUND; a file is NOT_A_DIRECTORY', async () => {
  let { a } = adapter({ get: async () => ({ data: { id: 'T', mimeType: 'application/vnd.google-apps.folder', trashed: true } }), list: async () => ({ data: { files: [] } }) });
  await assert.rejects(() => a.list('id:T'), (e) => e.code === 'FILE_NOT_FOUND');
  ({ a } = adapter({ get: async () => ({ data: { id: 'F', mimeType: 'text/plain', trashed: false } }), list: async () => ({ data: { files: [] } }) }));
  await assert.rejects(() => a.list('id:F'), (e) => e.code === 'NOT_A_DIRECTORY');
});

test('F175a: a visible folder lists as before, and the recursion checks only the anchor', async () => {
  const kids = { A: [{ id: 'S', name: 'sub', mimeType: 'application/vnd.google-apps.folder' }, { id: 'f', name: 'f.md', mimeType: 'text/plain', size: '3', modifiedTime: 't' }], S: [{ id: 'g', name: 'g.md', mimeType: 'text/plain', size: '1', modifiedTime: 't' }] };
  const { a, calls } = adapter({
    get: async () => ({ data: { id: 'A', mimeType: 'application/vnd.google-apps.folder', trashed: false } }),
    list: async (params) => ({ data: { files: kids[/'([^']+)' in parents/.exec(params.q)[1]] || [] } }),
  });
  a._resolvePathToId = async (p) => (p === 'id:A' ? 'A' : p.endsWith('/sub') ? 'S' : 'A');
  const e = await a.list('id:A', true);
  assert.deepEqual(e.map((x) => x.name).sort(), ['f.md', 'sub', 'sub/g.md']);
  assert.equal(calls.get.length, 1, 'one anchor check for the whole recursive listing');
  // a plain path lists without the check, as before
  const { a: b, calls: c2 } = adapter({ get: notFound, list: async () => ({ data: { files: [] } }) });
  assert.deepEqual(await b.list('/shared/x'), []);
  assert.equal(c2.get.length, 0);
});

test('D2: stat returns modified_by, the email only', async () => {
  const { a, calls } = adapter({ get: async () => ({ data: { size: '4', modifiedTime: 'm', headRevisionId: 'r', lastModifyingUser: { emailAddress: 'Member.Four@Agent-Index.ai', displayName: 'Member Four' } } }), list: async () => ({}) });
  const st = await a.stat('/shared/members/artifacts/h/member-folder.json');
  assert.equal(st.modified_by, 'member.four@agent-index.ai');
  const { a: b } = adapter({ get: async () => ({ data: { size: '4', lastModifyingUser: { displayName: 'Member Four' } } }), list: async () => ({}) });
  assert.equal((await b.stat('/x')).modified_by, null, 'never a display name');
});

// 03j J1 (finding 182): the saver's address through Drive's permission id, on request only.
const hidden = (extra = {}) => async () => ({ data: { size: '4', modifiedTime: 'm', headRevisionId: 'r', lastModifyingUser: { displayName: 'Member Four', permissionId: 'P4', ...extra } } });
const page = (permissions, nextPageToken) => ({ data: { permissions, ...(nextPageToken ? { nextPageToken } : {}) } });
const F = '/shared/members/artifacts/h/space-move-report.json';

test('J-1: address given: used as is, no sharing lookup', async () => {
  const { a, calls } = adapter({ get: async () => ({ data: { lastModifyingUser: { emailAddress: 'Member.Four@Agent-Index.ai', permissionId: 'P4' } } }), perms: async () => page([]) });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, 'member.four@agent-index.ai');
  assert.equal(calls.perms.length, 0);
});

test('J-2: address hidden: matched through the permission id (user entry)', async () => {
  const { a, calls } = adapter({ get: hidden(), perms: async () => page([{ id: 'G1', type: 'group', emailAddress: 'dev2@agent-index.ai' }, { id: 'P4', type: 'user', emailAddress: 'Member.Four@agent-index.ai' }]) });
  const st = await a.stat(F, { resolveSaver: true });
  assert.equal(st.modified_by, 'member.four@agent-index.ai');
  assert.equal(st.revision, 'r');
  assert.equal(calls.perms.length, 1);
  assert.equal(calls.perms[0].supportsAllDrives, true);
  assert.equal(calls.perms[0].fields, 'nextPageToken,permissions(id,type,emailAddress)');
  assert.equal(calls.perms[0].fileId, 'X');
});

test('J-3: the matching entry on page 2', async () => {
  const { a, calls } = adapter({ get: hidden(), perms: async (p) => (p.pageToken === 'T2' ? page([{ id: 'P4', type: 'user', emailAddress: 'member.four@agent-index.ai' }]) : page([{ id: 'Z', type: 'user', emailAddress: 'z@x' }], 'T2')) });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, 'member.four@agent-index.ai');
  assert.equal(calls.perms.length, 2);
});

test('J-4: an id that matches only a group entry is not a person: null', async () => {
  const { a, calls } = adapter({ get: hidden({ permissionId: 'G1' }), perms: async () => page([{ id: 'G1', type: 'group', emailAddress: 'dev2@agent-index.ai' }]) });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, null);
  assert.equal(calls.perms.length, 1);
});

test('J-5 / J-5b: no entry with the id, or a user entry without an address: null', async () => {
  let { a, calls } = adapter({ get: hidden(), perms: async () => page([{ id: 'Q', type: 'user', emailAddress: 'q@x' }]) });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, null);
  assert.equal(calls.perms.length, 1);
  ({ a } = adapter({ get: hidden(), perms: async () => page([{ id: 'P4', type: 'user' }]) }));
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, null);
});

test('J-6: a failed lookup leaves null and never fails the stat', async () => {
  const { a } = adapter({ get: hidden(), perms: async () => { const e = new Error('Forbidden'); e.code = 403; e.errors = [{ reason: 'insufficientFilePermissions' }]; throw e; } });
  const st = await a.stat(F, { resolveSaver: true });
  assert.equal(st.modified_by, null);
  assert.equal(st.size, 4);
  assert.equal(st.revision, 'r');
});

test('J-6b: a rate-limit 403 is retried once and then resolves', async () => {
  let n = 0;
  const { a, calls } = adapter({ get: hidden(), perms: async () => {
    if (n++ === 0) { const e = new Error('Rate Limit Exceeded'); e.code = 403; e.errors = [{ reason: 'rateLimitExceeded' }]; throw e; }
    return page([{ id: 'P4', type: 'user', emailAddress: 'member.four@agent-index.ai' }]);
  } });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, 'member.four@agent-index.ai');
  assert.equal(calls.perms.length, 2);
});

test('J-7: no lastModifyingUser at all: null, no lookup', async () => {
  const { a, calls } = adapter({ get: async () => ({ data: { size: '1' } }), perms: async () => page([]) });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, null);
  assert.equal(calls.perms.length, 0);
});

test('J-8: stat asks Drive for the saver\'s address and permission id', async () => {
  const { a, calls } = adapter({ get: async () => ({ data: {} }) });
  await a.stat(F);
  assert.match(calls.get[0].fields, /lastModifyingUser\(emailAddress,\s*permissionId\)/);
});

test('J-9: without resolveSaver, no lookup: null as before', async () => {
  const { a, calls } = adapter({ get: hidden(), perms: async () => page([{ id: 'P4', type: 'user', emailAddress: 'member.four@agent-index.ai' }]) });
  assert.equal((await a.stat(F)).modified_by, null);
  assert.equal((await a.stat(F, {})).modified_by, null);
  assert.equal(calls.perms.length, 0);
});

test('J-9b: on a Shared Drive connection the lookup passes supportsAllDrives too', async () => {
  const { a, calls } = adapter({ connection: { drive_id: 'D' }, get: hidden(), perms: async () => page([{ id: 'P4', type: 'user', emailAddress: 'member.four@agent-index.ai' }]) });
  assert.equal((await a.stat(F, { resolveSaver: true })).modified_by, 'member.four@agent-index.ai');
  assert.equal(calls.get[0].supportsAllDrives, true);
  assert.equal(calls.perms[0].supportsAllDrives, true);
});

test('J-10: exec routes resolve_modified_by to stat, and the argument check accepts it', async () => {
  const { readFileSync } = await import('node:fs');
  const exec = readFileSync(new URL('../exec.mjs', import.meta.url), 'utf8');
  assert.match(exec, /adapter\.stat\(args\.path, \{ resolveSaver: args\.resolve_modified_by === true \}\)/);
  const { TOOL_ARGS } = await import('../tool-args.mjs');
  assert.deepEqual(TOOL_ARGS.aifs_stat, ['path', 'resolve_modified_by']);
});
