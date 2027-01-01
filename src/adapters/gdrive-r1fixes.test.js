// core 4.3.0 round-1 fixes (03h): listing an id-anchored folder the caller can't see (finding 175)
// and who last saved an item (03h D2, finding 178).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveAdapter } from './gdrive.js';

function adapter({ get, list }) {
  const a = new GoogleDriveAdapter();
  a.connection = {}; // My Drive shape: no drive_id branches
  a._ensureAuth = () => {};
  a._resolvePathToId = async (p) => (p.startsWith('id:') ? p.slice(3).split('/').pop() : 'X');
  a._withAutoRefresh = async (fn) => fn();
  const calls = { get: [], list: 0 };
  a.drive = { files: {
    get: async (params) => { calls.get.push(params); return get(params); },
    list: async (params) => { calls.list++; return list(params); },
  } };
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
  assert.match(calls.get[0].fields, /lastModifyingUser\(emailAddress\)/);
  assert.equal(st.modified_by, 'member.four@agent-index.ai');
  const { a: b } = adapter({ get: async () => ({ data: { size: '4', lastModifyingUser: { displayName: 'Member Four' } } }), list: async () => ({}) });
  assert.equal((await b.stat('/x')).modified_by, null, 'never a display name');
});
