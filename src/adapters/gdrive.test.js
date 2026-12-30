// Platform Reliability (2.6.0) unit tests — node:test, fully mocked Drive.
// Covers: sentinel detection (all encodings), flakyread retry semantics
// (stat-gated empty-read retries, transient NOT_FOUND re-resolution,
// genuine-empty passthrough, AIFS_READ_UNRELIABLE), and sentinel-aware
// write verification (pass / heal-on-retry / AIFS_WRITE_VERIFY_FAILED).
//
// Live-backend behavior (byte-exact reads through the exec layer, binary
// round-trip, >128KB content_file writes) is covered by the release test
// plan suites S1.1–S1.3 on a real Drive — these tests pin the logic.

import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  GoogleDriveAdapter,
  detectSentinel,
  AIFS_SENTINEL,
  READ_RETRY_BACKOFF_MS,
} from './gdrive.js';

// ─── detectSentinel ───────────────────────────────────────────────────

test('detectSentinel: markdown encoding', () => {
  assert.equal(detectSentinel(`# Doc\n\nbody\n\n<!-- ${AIFS_SENTINEL} -->\n`), 'md');
  assert.equal(detectSentinel(`# Doc\n\n<!-- ${AIFS_SENTINEL} -->\n\n   \n`), 'md'); // trailing ws ok
});

test('detectSentinel: json reserved key (closing braces after key)', () => {
  assert.equal(detectSentinel(`{\n  "a": 1,\n  "_file_end": "${AIFS_SENTINEL}"\n}\n`), 'json');
});

test('detectSentinel: script comment encodings', () => {
  assert.equal(detectSentinel(`#!/bin/bash\necho hi\n# ${AIFS_SENTINEL}\n`), 'hash');
  assert.equal(detectSentinel(`const x = 1;\n// ${AIFS_SENTINEL}\n`), 'slash');
});

test('detectSentinel: negatives', () => {
  assert.equal(detectSentinel('plain text, no marker\n'), null);
  assert.equal(detectSentinel(`<!-- ${AIFS_SENTINEL} -->\ntrailing content after marker`), null);
  assert.equal(detectSentinel('base64:aGVsbG8='), null); // binary never checked
  assert.equal(detectSentinel(''), null);
  assert.equal(detectSentinel(`truncated mid <!-- ${AIFS_SENTINEL} -`), null);
});

// ─── test harness: adapter with mocked Drive ──────────────────────────

function mockAdapter({ getImpls = [], updateImpl, createImpl } = {}) {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = {}; // My Drive shape — no drive_id branches
  adapter._ensureAuth = () => {};
  adapter._resolvePathToId = async () => 'file-1';
  // 2.13.0: write() resolves through _resolvePathToIdEx; a freshly queried id (not from the
  // cache) needs no pre-write state check, so the call counts below are as in 2.12.0 except
  // where the new head checks are noted.
  adapter._resolvePathToIdEx = async () => ({ id: 'file-1', fromCache: false });
  adapter._ensureParentDirs = async () => 'parent-1';
  adapter._sleep = async () => {};
  const calls = { get: 0, update: 0, create: 0 };
  adapter.drive = {
    files: {
      get: async (params, opts) => {
        calls.get++;
        const impl = getImpls.length === 1 ? getImpls[0] : getImpls.shift();
        if (!impl) throw new Error('mock: unexpected files.get call');
        return impl(params, opts);
      },
      update: async (params) => {
        calls.update++;
        return (updateImpl ?? (() => ({ data: { id: 'file-1', mimeType: 'text/plain', headRevisionId: 'rev-1' } })))(params);
      },
      create: async (params) => {
        calls.create++;
        return (createImpl ?? (() => ({ data: { id: 'file-new', mimeType: 'text/plain', headRevisionId: 'rev-1' } })))(params);
      },
    },
  };
  return { adapter, calls };
}

const media = (s) => ({ data: Buffer.from(s) });
const meta = (size) => ({ data: { size: String(size) } });

// ─── read: flakyread semantics ────────────────────────────────────────

test('read: transient empty heals via stat-gate + retry', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => media(''),        // 1st content fetch: empty (flaky)
      () => meta(11),         // stat-gate: metadata says 11 bytes
      () => media('hello world'), // retry: real content
    ],
  });
  const out = await adapter.read('/x.md');
  assert.equal(out, 'hello world');
  assert.equal(calls.get, 3);
});

test('read: genuinely empty file returns "" with no retries', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => media(''),  // content fetch: empty
      () => meta(0),    // metadata confirms size 0
    ],
  });
  const out = await adapter.read('/empty.txt');
  assert.equal(out, '');
  assert.equal(calls.get, 2); // no backoff retries for a real empty file
});

test('read: persistent empty for non-empty file -> AIFS_READ_UNRELIABLE', async () => {
  const { adapter } = mockAdapter({
    getImpls: [() => media('')], // single impl: EVERY fetch returns empty
  });
  // patch the lone stat call: distinguish by params.fields
  const origGet = adapter.drive.files.get;
  adapter.drive.files.get = async (params, opts) =>
    params.fields ? meta(42) : origGet(params, opts);
  await assert.rejects(
    () => adapter.read('/x.md'),
    (err) => err.code === 'AIFS_READ_UNRELIABLE'
      && err.details?.retries === READ_RETRY_BACKOFF_MS.length
  );
});

// ─── read: integrity on non-empty reads (2.11.6, bug 733b) ────────────

const md5hex = (str) => createHash('md5').update(Buffer.from(str)).digest('hex');
const metaFull = (str, extra = {}) => ({ data: { size: String(Buffer.byteLength(str)), md5Checksum: md5hex(str), ...extra } });

test('read: short body heals on retry (size mismatch, 733b)', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => media('hello wor'),          // truncated body
      () => metaFull('hello world'),     // metadata: 11 bytes
      () => media('hello world'),        // retry body
      () => metaFull('hello world'),     // retry metadata
    ],
  });
  assert.equal(await adapter.read('/x.md'), 'hello world');
  assert.equal(calls.get, 4);
});

test('read: stale body with matching size but wrong md5 -> AIFS_READ_UNRELIABLE after retries (733b)', async () => {
  const { adapter } = mockAdapter({});
  adapter.drive.files.get = async (params) => (params.fields ? metaFull('new content') : media('old content'));
  await assert.rejects(
    () => adapter.read('/x.md'),
    (err) => err.code === 'AIFS_READ_UNRELIABLE' && err.details?.reason === 'checksum_mismatch'
      && err.details?.retries === READ_RETRY_BACKOFF_MS.length
  );
});

test('read: matching size + md5 returns on the first fetch (one metadata call)', async () => {
  const { adapter, calls } = mockAdapter({ getImpls: [() => media('abc'), () => metaFull('abc')] });
  assert.equal(await adapter.read('/x.md'), 'abc');
  assert.equal(calls.get, 2);
});

test('read: a failed metadata call does not fail a non-empty read (733b)', async () => {
  const { adapter } = mockAdapter({});
  adapter.drive.files.get = async (params) => {
    if (params.fields) throw Object.assign(new Error('backend error'), { code: 500 });
    return media('body');
  };
  assert.equal(await adapter.read('/x.md'), 'body');
});

test('read: native Google file and missing md5 are not checked (733b)', async () => {
  const a = mockAdapter({ getImpls: [() => media('exported'), () => ({ data: { mimeType: 'application/vnd.google-apps.document' } })] });
  assert.equal(await a.adapter.read('/doc'), 'exported');
  const b = mockAdapter({ getImpls: [() => media('abc'), () => ({ data: { size: '3' } })] });
  assert.equal(await b.adapter.read('/x.md'), 'abc');
});

test('read: transient NOT_FOUND re-resolves once before failing', async () => {
  const { adapter } = mockAdapter({ getImpls: [() => media('ok')] });
  let resolveCalls = 0;
  adapter._resolvePathToId = async () => (++resolveCalls === 1 ? null : 'file-1');
  const out = await adapter.read('/flaky.md');
  assert.equal(out, 'ok');
  assert.equal(resolveCalls, 2);
});

test('read: genuinely missing file still throws NOT_FOUND (after one re-resolve)', async () => {
  const { adapter } = mockAdapter({ getImpls: [() => media('never')] });
  let resolveCalls = 0;
  adapter._resolvePathToId = async () => { resolveCalls++; return null; };
  await assert.rejects(() => adapter.read('/gone.md'));
  assert.equal(resolveCalls, 2);
});

// ─── write: sentinel verification + M2 durable read-back ──────────────
//
// M2 (2.8.0) adds an unconditional committed-size read-back BEFORE the
// sentinel re-read, so every write now issues at least one `fields=size`
// metadata GET (returned by meta() from the getImpls queue). Sentinel tests
// front-load a matching meta() so the M2 gate passes cleanly and the sentinel
// path is exercised in isolation.

const STAMPED = `# Doc\n\nbody\n\n<!-- ${AIFS_SENTINEL} -->\n`;
const STAMPED_BYTES = Buffer.byteLength(STAMPED, 'utf-8');
const JSON_DOC = JSON.stringify({ a: 1, b: 'two', c: [3, 4, 5], note: 'no sentinel here' });
const JSON_BYTES = Buffer.byteLength(JSON_DOC, 'utf-8');

test('write: stamped content, sentinel survives -> M2 pass + one sentinel verify', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => meta(STAMPED_BYTES), // M2 committedSize: matches
      () => meta(STAMPED_BYTES), // 2.13.0: head check before the sentinel read-back
      () => media(STAMPED),      // sentinel verify: intact
    ],
  });
  const res = await adapter.write('/doc.md', STAMPED);
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.update, 1); // existingId path (resolve returns file-1)
  assert.equal(calls.get, 3);    // committedSize + head check + sentinel verify
});

test('write: sentinel lost once -> rewrite heals', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => meta(STAMPED_BYTES),         // M2 committedSize: matches
      () => meta(STAMPED_BYTES),         // 2.13.0: head check (still ours)
      () => media(STAMPED.slice(0, 12)), // sentinel verify #1: tail-truncated read-back
      () => meta(STAMPED_BYTES),         // 2.13.0: guarded rewrite's head check (still ours)
      () => meta(STAMPED_BYTES),         // 2.13.0: head check before verify #2
      () => media(STAMPED),              // sentinel verify #2 (after rewrite): intact
    ],
  });
  const res = await adapter.write('/doc.md', STAMPED);
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.update, 2); // original + healing rewrite
  assert.equal(calls.get, 6);    // committedSize + two (head check + sentinel verify) + the rewrite's head check
});

test('write: sentinel never survives -> AIFS_WRITE_VERIFY_FAILED', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => meta(STAMPED_BYTES),       // M2 committedSize: matches (isolate the sentinel path)
      () => meta(STAMPED_BYTES),       // 2.13.0: head check
      () => media('truncated garbag'), // sentinel verify #1: fails
      () => meta(STAMPED_BYTES),       // 2.13.0: guarded rewrite's head check
      () => meta(STAMPED_BYTES),       // 2.13.0: head check
      () => media('truncated garbag'), // sentinel verify #2: fails
    ],
  });
  await assert.rejects(
    () => adapter.write('/doc.md', STAMPED),
    (err) => err.code === 'AIFS_WRITE_VERIFY_FAILED' && err.details?.sentinel_kind === 'md'
  );
  assert.equal(calls.update, 2); // exactly one retry, then loud failure
});

test('write: unstamped content -> M2 size read-back, no sentinel verify', async () => {
  const body = 'no marker here\n';
  const { adapter, calls } = mockAdapter({ getImpls: [() => meta(Buffer.byteLength(body, 'utf-8'))] });
  const res = await adapter.write('/notes.txt', body);
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.get, 1); // committedSize only; unstamped => no sentinel re-read
});

test('write: binary (base64:) -> M2 verifies decoded byte length, no sentinel verify', async () => {
  const raw = 'png-bytes';
  const { adapter, calls } = mockAdapter({ getImpls: [() => meta(raw.length)] });
  const res = await adapter.write('/logo.png', 'base64:' + Buffer.from(raw).toString('base64'));
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.get, 1); // committedSize on decoded length; binary is never sentinel-verified
});

// ─── write: M2 durable read-back on non-sentinel content ──────────────

test('write: M2 durable read-back matches -> success (non-sentinel JSON)', async () => {
  const { adapter, calls } = mockAdapter({ getImpls: [() => meta(JSON_BYTES)] });
  const res = await adapter.write('/collection.json', JSON_DOC);
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.update, 1);
  assert.equal(calls.get, 1); // committedSize; no sentinel on plain JSON
});

test('write: M2 committed size mismatches once -> rewrite heals', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => meta(JSON_BYTES - 5), // committedSize #1: torn (short)
      () => meta(JSON_BYTES - 5), // 2.13.0: guarded rewrite's head check (still ours)
      () => meta(JSON_BYTES),     // committedSize #2 (after rewrite): correct
    ],
  });
  const res = await adapter.write('/collection.json', JSON_DOC);
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.update, 2); // original + healing rewrite
  assert.equal(calls.get, 3);
});

test('write: M2 committed size persistently wrong -> AIFS_WRITE_VERIFY_FAILED', async () => {
  const { adapter, calls } = mockAdapter({
    getImpls: [
      () => meta(JSON_BYTES - 5),
      () => meta(JSON_BYTES - 5), // 2.13.0: guarded rewrite's head check
      () => meta(JSON_BYTES - 5),
    ],
  });
  await assert.rejects(
    () => adapter.write('/collection.json', JSON_DOC),
    (err) => err.code === 'AIFS_WRITE_VERIFY_FAILED'
      && err.details?.verify === 'durable-readback'
      && err.details?.expected_bytes === JSON_BYTES
      && err.details?.actual_bytes === JSON_BYTES - 5
  );
  assert.equal(calls.update, 2); // one rewrite, then loud failure
});

test('write: M2 best-effort -> unreadable committed size never fails the write', async () => {
  // Metadata GET returns no size field => committedSize() returns null =
  // "cannot confirm", so the write succeeds rather than failing falsely.
  const { adapter, calls } = mockAdapter({ getImpls: [() => ({ data: {} })] });
  const res = await adapter.write('/collection.json', JSON_DOC);
  assert.equal(res.revision, 'rev-1');
  assert.equal(calls.update, 1); // no rewrite
});

test('write: M2 response-size mismatch -> AIFS_WRITE_VERIFY_FAILED before read-back', async () => {
  // The update RESPONSE reports a wrong stored size => fail immediately,
  // before the durable read-back is even attempted.
  const { adapter, calls } = mockAdapter({
    updateImpl: () => ({ data: { id: 'file-1', mimeType: 'text/plain', headRevisionId: 'rev-1', size: String(JSON_BYTES - 3) } }),
  });
  await assert.rejects(
    () => adapter.write('/collection.json', JSON_DOC),
    (err) => err.code === 'AIFS_WRITE_VERIFY_FAILED' && err.details?.actual_bytes === JSON_BYTES - 3
  );
  assert.equal(calls.get, 0); // threw before any read-back
});

// ─── search: resolvable result locators (searchpathunresolvable, C.1.3.7) ──

test('search: uncached hit returns an id:{id} anchor + id, not a fabricated /{name}', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = {};            // My Drive shape — no drive_id/_listParams branch
  adapter._ensureAuth = () => {};
  adapter._idToPath = () => null;     // uncached — force the fallback path
  adapter.drive = { files: { list: async () => ({ data: { files: [
    { id: 'FILE123', name: 'gd-test', mimeType: 'application/json',
      owners: [{ emailAddress: 't@x' }], modifiedTime: '2026-07-06T00:00:00Z' },
  ] } }) } };
  const { results } = await adapter.search({ scope: '/', nameContains: 'gd-test' });
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 'FILE123');
  assert.equal(results[0].path, 'id:FILE123'); // resolvable anchor, NOT '/gd-test'
});

test('search: cached hit keeps its real human-readable path (and still carries id)', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = {};
  adapter._ensureAuth = () => {};
  adapter._idToPath = (id) => (id === 'FILE9' ? '/library/gd-test' : null);
  adapter.drive = { files: { list: async () => ({ data: { files: [
    { id: 'FILE9', name: 'gd-test', mimeType: 'application/json', owners: [], modifiedTime: null },
  ] } }) } };
  const { results } = await adapter.search({ scope: '/', nameContains: 'gd-test' });
  assert.equal(results[0].path, '/library/gd-test');
  assert.equal(results[0].id, 'FILE9');
});

// ─── writeBatch: duplicate-parent-folder guard (bug bulkuploadserial) ──
// Google Drive permits same-named siblings, so unserialized concurrent
// writes to /a/b/f1 + /a/b/f2 can each create their own /a/b. writeBatch
// pre-ensures the UNIQUE parent set once through the locked _ensureParentDirs,
// so a batch sharing a brand-new parent creates that parent EXACTLY once.

test('writeBatch: a shared new parent is created exactly once across the batch', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs/promises');

  const adapter = new GoogleDriveAdapter();
  adapter.connection = {};                 // My Drive shape — no drive_id branches
  adapter._ensureAuth = () => {};
  adapter._folderLocks = new Map();
  adapter._lockDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifs-lock-'));
  adapter._getRootId = async () => 'root'; // avoid a live root lookup
  adapter._resolvePathToId = async () => null; // nothing pre-exists (all new)

  const created = { folders: [], files: [] };
  adapter.drive = {
    files: {
      // folder-existence query inside _ensureParentDirsInner → always "absent"
      list: async () => ({ data: { files: [] } }),
      create: async (params) => {
        const body = params.requestBody;
        if (body.mimeType === 'application/vnd.google-apps.folder') {
          created.folders.push(body.name);
          return { data: { id: 'folder-' + body.name, mimeType: body.mimeType } };
        }
        created.files.push(body.name);
        return { data: { id: 'file-' + body.name, mimeType: 'text/plain', headRevisionId: 'r' } };
      },
      // committedSize()/verify path: size absent → "cannot confirm" (no false failure)
      get: async () => ({ data: {} }),
      update: async () => ({ data: { id: 'x', mimeType: 'text/plain', headRevisionId: 'r' } }),
    },
  };

  const res = await adapter.writeBatch([
    { path: '/a/b/f1.md', content: 'one' },
    { path: '/a/b/f2.md', content: 'two' },
    { path: '/a/b/f3.md', content: 'three' },
  ]);

  // The shared parents /a and /a/b are each created ONCE despite 3 files.
  assert.equal(created.folders.filter((n) => n === 'a').length, 1);
  assert.equal(created.folders.filter((n) => n === 'b').length, 1);
  // All three files were written.
  assert.equal(res.succeeded, 3);
  assert.equal(res.failed, 0);
  assert.equal(created.files.length, 3);

  await fs.rm(adapter._lockDir, { recursive: true, force: true });
});

// ─── list: rootsilent (non-member empty root must fail loud) ──────────

test('list: a non-Drive-member empty root listing fails loud (rootsilent)', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = { drive_id: 'DRIVE1' };
  adapter._ensureAuth = () => {};
  adapter._resolvePathToId = async () => 'DRIVE1';           // "/" resolves to the drive root
  adapter._listParams = async () => ({ corpora: 'drive', driveId: 'DRIVE1', includeItemsFromAllDrives: true, supportsAllDrives: true });
  adapter._detectDriveMembership = async () => false;         // NOT a drive member
  adapter.drive = { files: { list: async () => ({ data: { files: [] } }) } };
  await assert.rejects(
    () => adapter.list('/'),
    (err) => err.code === 'AIFS_ROOT_NOT_ENUMERABLE'
  );
});

test('list: a Drive-member empty root listing returns [] normally (no false alarm)', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = { drive_id: 'DRIVE1' };
  adapter._ensureAuth = () => {};
  adapter._resolvePathToId = async () => 'DRIVE1';
  adapter._listParams = async () => ({ corpora: 'drive', driveId: 'DRIVE1', includeItemsFromAllDrives: true, supportsAllDrives: true });
  adapter._detectDriveMembership = async () => true;          // IS a drive member
  adapter.drive = { files: { list: async () => ({ data: { files: [] } }) } };
  const out = await adapter.list('/');
  assert.deepEqual(out, []);
});

// ─── getPermissions: owner role (bug getpermsownerwriter) ─────────────
// A My-Drive-hosted item's owner must surface with a literal `owner` role,
// NOT `writer`. Verification logic keys on `owner` to find the true owner.
// reader/writer mappings are unchanged; Shared-Drive items never carry an
// `owner` permission (ownership is the drive's → organizer → writer).

function permsAdapter(permissions, connection = {}) {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = connection;
  adapter._ensureAuth = () => {};
  adapter._resolvePathToId = async () => 'file-1';
  adapter._lastPermsFields = null;
  adapter.drive = {
    // 2.13.0 (listing v2): the caller's capabilities come first; an editor sees the listing.
    files: {
      get: async () => ({ data: { id: 'file-1', driveId: connection.drive_id || undefined, mimeType: 'text/plain', parents: ['PARENT-1'], capabilities: { canEdit: true } } }),
    },
    permissions: {
      list: async (params) => {
        adapter._lastPermsFields = params?.fields ?? null;
        return { data: { permissions } };
      },
    },
  };
  return adapter;
}

test('getPermissions: My-Drive owner (role:"owner") surfaces as owner, not writer', async () => {
  const adapter = permsAdapter([
    { id: 'p1', emailAddress: 'owner@x', type: 'user', role: 'owner' },
    { id: 'p2', emailAddress: 'collab@x', type: 'user', role: 'writer' },
    { id: 'p3', emailAddress: 'viewer@x', type: 'user', role: 'reader' },
  ]);
  const { permissions } = await adapter.getPermissions('/doc.md');
  const byEmail = Object.fromEntries(permissions.map((p) => [p.subject, p.role]));
  assert.equal(byEmail['owner@x'], 'owner');  // bug getpermsownerwriter: was 'writer'
  assert.equal(byEmail['collab@x'], 'writer'); // unchanged
  assert.equal(byEmail['viewer@x'], 'reader'); // unchanged
});

test('getPermissions: does NOT request the invalid `owner` permission field (getpermsinvalidownerfield guard)', async () => {
  const adapter = permsAdapter([
    { id: 'p1', emailAddress: 'owner@x', type: 'user', role: 'owner' },
  ]);
  const { permissions } = await adapter.getPermissions('/doc.md');
  assert.equal(permissions[0].role, 'owner'); // owner still detected via role
  // The Drive v3 *permission* resource has NO `owner` field; requesting it makes
  // permissions.list fail with "Invalid field selection owner" (2.11.0 regression).
  assert.ok(adapter._lastPermsFields, 'fields selector should have been recorded');
  assert.ok(
    !/permissions\([^)]*\bowner\b/.test(adapter._lastPermsFields),
    'fields selector must not request the invalid `owner` permission field'
  );
});

test('getPermissions: Shared-Drive item has no owner (organizer → writer, unchanged)', async () => {
  const adapter = permsAdapter(
    [{ id: 'p1', emailAddress: 'mgr@x', type: 'user', role: 'organizer' }],
    { drive_id: 'DRIVE1' }
  );
  const { permissions } = await adapter.getPermissions('/doc.md');
  assert.equal(permissions[0].role, 'writer'); // organizer still collapses to writer
});


// ─── getPermissions: direct grant layered on inherited access (getpermsinheritedmask) ───
// Drive returns ONE permission per principal with permissionDetails[] listing each
// source. A direct writer on top of an inherited reader must surface as TWO entries.

test('getPermissions: direct writer + inherited reader on the same principal → two entries', async () => {
  const adapter = permsAdapter(
    [{
      id: 'g1', emailAddress: 'all@x', type: 'group', role: 'writer',
      permissionDetails: [
        { permissionType: 'file', role: 'reader', inherited: true, inheritedFrom: 'SHARED-ID' },
        { permissionType: 'file', role: 'writer', inherited: false },
      ],
    }],
    { drive_id: 'DRIVE1' }
  );
  adapter.pathCache = new Map([['/shared', { id: 'SHARED-ID' }]]);
  const { permissions } = await adapter.getPermissions('/shared/projects/');
  const direct = permissions.find((p) => p.inherited_from === null);
  const inh = permissions.find((p) => p.inherited_from !== null);
  assert.ok(direct, 'the direct grant must be reported');
  assert.equal(direct.role, 'writer');
  assert.equal(direct.subject, 'all@x');
  assert.ok(inh, 'the inherited grant must still be reported');
  assert.equal(inh.role, 'reader');
  assert.equal(inh.inherited_from, '/shared');
});

test('getPermissions: includeInherited:false keeps the direct grant of a mixed permission', async () => {
  const adapter = permsAdapter(
    [{
      id: 'g1', emailAddress: 'all@x', type: 'group', role: 'writer',
      permissionDetails: [
        { permissionType: 'file', role: 'reader', inherited: true, inheritedFrom: 'SHARED-ID' },
        { permissionType: 'file', role: 'writer', inherited: false },
      ],
    }],
    { drive_id: 'DRIVE1' }
  );
  const { permissions } = await adapter.getPermissions('/x/', { includeInherited: false });
  assert.equal(permissions.length, 1);
  assert.equal(permissions[0].role, 'writer');
  assert.equal(permissions[0].inherited_from, null);
});

test('getPermissions: purely inherited permissions → inherited entries; include_inherited:false removes them (still visible)', async () => {
  // 2.13.0: a listing with no owner or editor is incomplete_listing (part E §6.3), so this case
  // carries the drive manager (inherited through Shared Drive membership) as well.
  const adapter = permsAdapter(
    [{
      id: 'g1', emailAddress: 'all@x', type: 'group', role: 'reader',
      permissionDetails: [{ permissionType: 'file', role: 'reader', inherited: true, inheritedFrom: 'SHARED-ID' }],
    }, {
      id: 'u1', emailAddress: 'mgr@x', type: 'user', role: 'organizer',
      permissionDetails: [{ permissionType: 'member', role: 'organizer', inherited: true, inheritedFrom: 'DRIVE1' }],
    }],
    { drive_id: 'DRIVE1' }
  );
  const { permissions, visible } = await adapter.getPermissions('/x/');
  assert.equal(visible, true);
  assert.equal(permissions.length, 2);
  assert.equal(permissions[0].role, 'reader');
  assert.ok(permissions[0].inherited_from);
  const none = await adapter.getPermissions('/x/', { includeInherited: false });
  assert.equal(none.visible, true);
  assert.equal(none.permissions.length, 0);
});

test('getPermissions: duplicate sources (file + member detail) are de-duplicated', async () => {
  const adapter = permsAdapter(
    [{
      id: 'u1', emailAddress: 'mgr@x', type: 'user', role: 'organizer',
      permissionDetails: [
        { permissionType: 'member', role: 'organizer', inherited: true, inheritedFrom: 'DRIVE1' },
        { permissionType: 'file', role: 'organizer', inherited: true, inheritedFrom: 'DRIVE1' },
      ],
    }],
    { drive_id: 'DRIVE1' }
  );
  const { permissions } = await adapter.getPermissions('/x/');
  assert.equal(permissions.length, 1);
  assert.equal(permissions[0].role, 'writer');
});

// AIFS:FILE-END (in a JS comment, the test file practices the standard:)
// AIFS:FILE-END

// ─── crossorgpath (2.11.3): drive-root fallback scoped to this org's drive ──

function nonMemberResolver(globalFiles) {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = { drive_id: 'DRIVE_A' };
  adapter._ensureAuth = () => {};
  adapter._detectDriveMembership = async () => false;
  adapter._withAutoRefresh = (fn) => fn();
  const queries = [];
  adapter.drive = {
    files: {
      list: async (params) => {
        queries.push(params);
        if (params.corpora === 'allDrives') return { data: { files: globalFiles } };
        return { data: { files: [] } }; // "'DRIVE_A' in parents" is empty for a non-member
      },
    },
  };
  return { adapter, queries };
}

test('resolve: single same-named match in ANOTHER drive is ignored (crossorgpath)', async () => {
  const { adapter } = nonMemberResolver([
    { id: 'OTHER-CORE', name: 'agent-index-core', driveId: 'DRIVE_B', parents: ['DRIVE_B'] },
  ]);
  assert.equal(await adapter._resolvePathToId('/agent-index-core'), null);
  assert.equal(adapter.pathCache.get('/agent-index-core'), undefined);
});

test('resolve: in-drive match wins over same-named matches elsewhere', async () => {
  const { adapter, queries } = nonMemberResolver([
    { id: 'OTHER-CORE', name: 'agent-index-core', driveId: 'DRIVE_B', parents: ['DRIVE_B'] },
    { id: 'MY-CORE', name: 'agent-index-core', driveId: 'DRIVE_A' },
    { id: 'STRAY', name: 'agent-index-core' }, // My Drive, no driveId
  ]);
  assert.equal(await adapter._resolvePathToId('/agent-index-core'), 'MY-CORE');
  const fb = queries.find((q) => q.corpora === 'allDrives');
  assert.match(fb.fields, /driveId/);
});

test('resolve: single in-drive match with invisible parent is still accepted', async () => {
  const { adapter } = nonMemberResolver([{ id: 'MY-CORE', name: 'agent-index-core', driveId: 'DRIVE_A' }]);
  assert.equal(await adapter._resolvePathToId('/agent-index-core'), 'MY-CORE');
});

test('resolve: several in-drive matches tie-break on parent, else fail loud', async () => {
  const two = [
    { id: 'ROOT-ONE', name: 'shared', driveId: 'DRIVE_A', parents: ['DRIVE_A'] },
    { id: 'NESTED', name: 'shared', driveId: 'DRIVE_A', parents: ['SOMEFOLDER'] },
  ];
  assert.equal(await nonMemberResolver(two).adapter._resolvePathToId('/shared'), 'ROOT-ONE');
  const amb = [
    { id: 'X1', name: 'shared', driveId: 'DRIVE_A' },
    { id: 'X2', name: 'shared', driveId: 'DRIVE_A' },
  ];
  await assert.rejects(() => nonMemberResolver(amb).adapter._resolvePathToId('/shared'), /Ambiguous path segment/);
});

// ─── readencodingignored (2.11.3) ────────────────────────────────────

test('read: encoding:"base64" returns base64: form even for text content', async () => {
  const { adapter } = mockAdapter({ getImpls: [() => media('hello')] });
  assert.equal(await adapter.read('/x.txt', { encoding: 'base64' }), 'base64:' + Buffer.from('hello').toString('base64'));
  const { adapter: a2 } = mockAdapter({ getImpls: [() => media('hello')] });
  assert.equal(await a2.read('/x.txt'), 'hello');
});

// ─── xferitemdrive (2.11.4): ownership transfer decided by the item's drive ──

function xferAdapter({ itemDriveId = undefined, mimeType = 'application/vnd.google-apps.folder', children = {}, failIds = [] } = {}) {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = { drive_id: 'ORG_DRIVE' }; // a Shared-Drive org
  adapter._ensureAuth = () => {};
  adapter._withAutoRefresh = (fn) => fn();
  adapter._resolvePathToId = async () => 'ROOT';
  const created = [];
  adapter.drive = {
    files: {
      get: async () => ({ data: { id: 'ROOT', mimeType, driveId: itemDriveId } }),
      list: async (p) => {
        const parent = /'([^']+)' in parents/.exec(p.q)[1];
        return { data: { files: children[parent] || [] } };
      },
    },
    permissions: {
      create: async (p) => {
        if (failIds.includes(p.fileId)) { const e = new Error('nope'); e.code = 500; throw e; }
        created.push(p.fileId);
        return { data: {} };
      },
    },
  };
  return { adapter, created };
}

test('transferOwnership: My-Drive folder on a Shared-Drive org transfers folder + owned contents', async () => {
  const { adapter, created } = xferAdapter({
    children: {
      ROOT: [
        { id: 'DOC', mimeType: 'text/markdown', ownedByMe: true },
        { id: 'META', mimeType: 'application/json', ownedByMe: true },
        { id: 'ASSETS', mimeType: 'application/vnd.google-apps.folder', ownedByMe: true },
        { id: 'NOTMINE', mimeType: 'text/plain', ownedByMe: false },
      ],
      ASSETS: [{ id: 'IMG', mimeType: 'image/png', ownedByMe: true }],
    },
  });
  const r = await adapter.transferOwnership('id:ROOT', 'new@x.com');
  assert.deepEqual(created, ['ROOT', 'DOC', 'META', 'ASSETS', 'IMG']);
  assert.equal(r.items, 5);
  assert.equal(r.partial, undefined);
});

test('transferOwnership: an item inside a Shared Drive is NOT_IMPLEMENTED', async () => {
  const { adapter, created } = xferAdapter({ itemDriveId: 'ORG_DRIVE' });
  await assert.rejects(() => adapter.transferOwnership('id:ROOT', 'new@x.com'), (e) => e.code === 'NOT_IMPLEMENTED');
  assert.deepEqual(created, []);
});

test('transferOwnership: a failing child is reported, the item itself still transfers', async () => {
  const { adapter } = xferAdapter({
    children: { ROOT: [{ id: 'DOC', mimeType: 'text/markdown', ownedByMe: true }] },
    failIds: ['DOC'],
  });
  const r = await adapter.transferOwnership('id:ROOT', 'new@x.com');
  assert.equal(r.partial, true);
  assert.equal(r.failed_items[0].id, 'DOC');
});

test('stat: returns drive_id (null for My Drive)', async () => {
  const { adapter } = mockAdapter({ getImpls: [() => ({ data: { size: '3', driveId: 'SD1' } }), () => ({ data: { size: '3' } })] });
  adapter.connection = { drive_id: 'SD1' };
  adapter._withAutoRefresh = (fn) => fn();
  assert.equal((await adapter.stat('/a')).drive_id, 'SD1');
  assert.equal((await adapter.stat('/b')).drive_id, null);
});

test('getPermissions: a 403 names the read, not "share" (permsverb)', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = {};
  adapter._ensureAuth = () => {};
  adapter._withAutoRefresh = (fn) => fn();
  adapter._resolvePathToId = async () => 'F';
  adapter.drive = {
    files: { get: async () => ({ data: { id: 'F', capabilities: { canEdit: true } } }) },
    permissions: { list: async () => { const e = new Error('denied'); e.code = 403; throw e; } },
  };
  // 2.13.0 (listing v2, E5): a refused listing is visible:false / backend_refused, not an error.
  const r = await adapter.getPermissions('id:F');
  assert.equal(r.visible, false);
  assert.equal(r.reason, 'backend_refused');
  assert.deepEqual(r.permissions, []);
  // Other refusals still name the read (permsverb).
  adapter.drive.files.get = async () => { const e = new Error('denied'); e.code = 403; throw e; };
  await assert.rejects(() => adapter.getPermissions('id:F'), (e) => e.code === 'ACCESS_DENIED' && /read permissions of/.test(e.message));
});

// ─── getAuthStatus: refresh-failure classification (a1c4) ─────────────

function authAdapter(refreshImpl, writeImpl) {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = {};
  adapter.tokens = { access_token: 'a', refresh_token: 'r', expiry_date: Date.now() - 1000 };
  adapter.oauth2Client = { refreshAccessToken: refreshImpl, setCredentials: () => {} };
  adapter._writeCredential = writeImpl ?? (async () => {});
  adapter._getUserEmail = async () => 'me@x.com';
  return adapter;
}
const errWith = (props) => Object.assign(new Error(props.message || 'boom'), props);

test('authStatus: invalid_grant → reason "expired" + detail', async () => {
  const a = authAdapter(async () => {
    throw errWith({ message: 'invalid_grant', response: { status: 400, data: { error: 'invalid_grant' } } });
  });
  const s = await a.getAuthStatus();
  assert.equal(s.authenticated, false);
  assert.equal(s.reason, 'expired');
  assert.match(s.detail, /invalid_grant/);
});

test('authStatus: DNS / timeout failures → "network_error", never "expired"', async () => {
  for (const e of [
    errWith({ message: 'getaddrinfo ENOTFOUND oauth2.googleapis.com', code: 'ENOTFOUND' }),
    errWith({ message: 'request failed', cause: { code: 'ETIMEDOUT' } }),
  ]) {
    const s = await authAdapter(async () => { throw e; }).getAuthStatus();
    assert.equal(s.authenticated, false);
    assert.equal(s.reason, 'network_error');
  }
});

test('authStatus: TLS / proxy failures → "tls_or_proxy_error"', async () => {
  for (const e of [
    errWith({ message: 'self-signed certificate in certificate chain', code: 'SELF_SIGNED_CERT_IN_CHAIN' }),
    errWith({ message: 'unable to get local issuer certificate', code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }),
    errWith({ message: 'Proxy Authentication Required', response: { status: 407 } }),
  ]) {
    const s = await authAdapter(async () => { throw e; }).getAuthStatus();
    assert.equal(s.reason, 'tls_or_proxy_error');
  }
});

test('authStatus: credential file write failure → "credential_write_failed"', async () => {
  const a = authAdapter(
    async () => ({ credentials: { access_token: 'new', refresh_token: 'r', expiry_date: Date.now() + 3600e3 } }),
    async () => { throw errWith({ message: 'EROFS: read-only file system', code: 'EROFS' }); },
  );
  const s = await a.getAuthStatus();
  assert.equal(s.authenticated, false);
  assert.equal(s.reason, 'credential_write_failed');
  assert.match(s.detail, /EROFS/);
});

test('authStatus: unrecognised failure → "refresh_failed" with the message', async () => {
  const s = await authAdapter(async () => { throw new Error('clock skew weirdness'); }).getAuthStatus();
  assert.equal(s.reason, 'refresh_failed');
  assert.match(s.detail, /clock skew weirdness/);
});

test('authStatus: successful refresh still reports authenticated', async () => {
  const a = authAdapter(async () => ({ credentials: { access_token: 'n', refresh_token: 'r', expiry_date: Date.now() + 3600e3 } }));
  const s = await a.getAuthStatus();
  assert.equal(s.authenticated, true);
  assert.equal(s.user_identity, 'me@x.com');
});

test('_refreshToken: still throws NOT_AUTHENTICATED, tagged with the cause', async () => {
  const a = authAdapter(async () => { throw errWith({ message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }); });
  await assert.rejects(() => a._refreshToken(),
    (e) => e.code === 'NOT_AUTHENTICATED' && e.details.refresh_reason === 'network_error');
});

// ─── delete: Shared-Drive trash fallback on 403 (52e2) ────────────────

function deleteAdapter({ deleteStatus, trashImpl }) {
  const adapter = new GoogleDriveAdapter();
  adapter.connection = { drive_id: 'SD1' };
  adapter._ensureAuth = () => {};
  adapter._withAutoRefresh = (fn) => fn();
  adapter._resolvePathToId = async () => 'F';
  const calls = { delete: 0, update: [] };
  adapter.drive = {
    files: {
      delete: async () => { calls.delete++; throw errWith({ message: 'nope', code: deleteStatus }); },
      update: async (params) => { calls.update.push(params); return (trashImpl ?? (() => ({ data: {} })))(params); },
    },
  };
  return { adapter, calls };
}

test('delete: Shared-Drive writer gets 403 on delete → trashes instead', async () => {
  const { adapter, calls } = deleteAdapter({ deleteStatus: 403 });
  await adapter.delete('/shared/members/artifacts/h/x.txt');
  assert.equal(calls.delete, 1);
  assert.equal(calls.update.length, 1);
  assert.deepEqual(calls.update[0].requestBody, { trashed: true });
});

test('delete: 403 on delete AND on trash → ACCESS_DENIED with organizer/contentManager guidance', async () => {
  const { adapter } = deleteAdapter({
    deleteStatus: 403,
    trashImpl: () => { throw errWith({ message: 'insufficient', code: 403 }); },
  });
  await assert.rejects(() => adapter.delete('/shared/x.txt'),
    (e) => e.code === 'ACCESS_DENIED' && /delete or trash/.test(e.message) && /contentManager/.test(e.message));
});

test('delete (review round 1, finding 2): a rate-limit or quota 403 on delete is BACKEND_ERROR with its reason, never a trash', async () => {
  for (const reason of ['userRateLimitExceeded', 'storageQuotaExceeded']) {
    const { adapter, calls } = deleteAdapter({ deleteStatus: 403 });
    adapter.drive.files.delete = async () => { calls.delete++; throw Object.assign(errWith({ message: 'limited', code: 403 }), { errors: [{ reason }] }); };
    await assert.rejects(() => adapter.delete('/shared/x.txt'),
      (e) => e.code === 'BACKEND_ERROR' && e.details?.reason === reason);
    assert.equal(calls.update.length, 0, `${reason}: no trash attempt`);
  }
});

test('delete (finding 2): a rate-limit 403 on the trash fallback is BACKEND_ERROR, not ACCESS_DENIED', async () => {
  const { adapter } = deleteAdapter({
    deleteStatus: 403,
    trashImpl: () => { throw Object.assign(errWith({ message: 'limited', code: 403 }), { errors: [{ reason: 'rateLimitExceeded' }] }); },
  });
  await assert.rejects(() => adapter.delete('/shared/x.txt'),
    (e) => e.code === 'BACKEND_ERROR' && e.details?.reason === 'rateLimitExceeded');
});

test('delete: 404 on delete still trashes (unchanged)', async () => {
  const { adapter, calls } = deleteAdapter({ deleteStatus: 404 });
  await adapter.delete('/shared/x.txt');
  assert.equal(calls.update.length, 1);
});

// ─── read: stale cached id (d5f1) ─────────────────────────────────────

test('read: 404 on a cached id drops the entry, re-resolves, retries once', async () => {
  const { adapter } = mockAdapter({});
  delete adapter._resolvePathToId; // use the real resolver; stub the walk below
  delete adapter._resolvePathToIdEx;
  adapter.pathCache.set('/doc.md', { id: 'STALE', mimeType: 'text/plain' });
  let walks = 0;
  adapter._getRootId = async () => 'ROOT';
  adapter._withAutoRefresh = (fn) => fn();
  adapter.drive.files.list = async () => { walks++; return { data: { files: [{ id: 'FRESH', name: 'doc.md', mimeType: 'text/plain', parents: ['ROOT'] }] } }; };
  const seen = [];
  adapter.drive.files.get = async (params) => {
    if (params.alt === 'media') seen.push(params.fileId);
    if (params.fileId === 'STALE') throw errWith({ message: 'File not found', code: 404 });
    return params.fields ? { data: {} } : media('fresh content');
  };
  assert.equal(await adapter.read('/doc.md'), 'fresh content');
  assert.deepEqual(seen, ['STALE', 'FRESH']);
  assert.equal(walks, 1);
  assert.equal(adapter.pathCache.get('/doc.md').id, 'FRESH');
});

test('read: 404 without a cache hit is FILE_NOT_FOUND with no retry', async () => {
  const { adapter } = mockAdapter({ getImpls: [() => { throw errWith({ message: 'gone', code: 404 }); }] });
  let resolves = 0;
  adapter._resolvePathToId = async () => { resolves++; return 'F'; };
  await assert.rejects(() => adapter.read('/x.md'), (e) => e.code === 'FILE_NOT_FOUND');
  assert.equal(resolves, 1);
});

test('read: 404 persists after re-resolve → FILE_NOT_FOUND (retried only once)', async () => {
  const { adapter } = mockAdapter({ getImpls: [() => { throw errWith({ message: 'gone', code: 404 }); }] });
  adapter.pathCache.set('/x.md', { id: 'F', mimeType: 'text/plain' });
  let resolves = 0;
  adapter._resolvePathToId = async (p) => { resolves++; adapter.pathCache.set('/x.md', { id: 'F' }); return 'F'; };
  await assert.rejects(() => adapter.read('/x.md'), (e) => e.code === 'FILE_NOT_FOUND');
  assert.equal(resolves, 2);
});

// ─── 2.11.8: lock judgement without a startup sweep (locksweepcost, lockpidreuse) ───

import { lockIsBreakable, PROC_NONCE } from './gdrive.js';

test('lockIsBreakable: released, stale, reused PID, and a live holder', () => {
  const now = Date.now();
  assert.equal(lockIsBreakable({ pid: process.pid, nonce: PROC_NONCE, ts: now, released: true }, now), true);
  assert.equal(lockIsBreakable({ pid: 999999, ts: now - 31_000 }, now), true); // stale
  // A lock left by an earlier process that had our PID (sandboxes reuse small PIDs).
  assert.equal(lockIsBreakable({ pid: process.pid, nonce: 'someone-else', ts: now }, now), true);
  assert.equal(lockIsBreakable({ pid: process.pid, ts: now }, now), true); // pre-2.11.8 lock (no nonce), our PID
  // Our own live lock, and a live other process's fresh lock, are not breakable.
  assert.equal(lockIsBreakable({ pid: process.pid, nonce: PROC_NONCE, ts: now }, now), false);
  assert.equal(lockIsBreakable({ pid: process.ppid, nonce: 'x', ts: now }, now), false);
  assert.equal(lockIsBreakable(null, now), true);
});

test('initialize reads no lock files (no startup sweep)', async () => {
  const fsp = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const store = await fsp.mkdtemp(path.join(os.tmpdir(), 'aifs-store-'));
  await fsp.mkdir(path.join(store, 'locks'));
  // A lock left behind by a killed earlier process: unreadable JSON would have been rewritten by a sweep.
  const left = path.join(store, 'locks', 'x-1.lock');
  await fsp.writeFile(left, 'not json');
  const a = new GoogleDriveAdapter();
  await a.initialize({ client_id: 'c', client_secret: 's', root_folder_id: 'r' }, store);
  assert.equal(await fsp.readFile(left, 'utf-8'), 'not json'); // untouched: nothing swept
  await fsp.rm(store, { recursive: true, force: true });
});

// ─── Credential-store lock and plain re-sign-in message (bug 20261118-68dff8bf-143550-c1a2) ───

import { mkdtemp as _mkdtemp, writeFile as _writeFile, readFile as _readFile, rm as _rm } from 'node:fs/promises';
import _os from 'node:os';
import _path from 'node:path';

async function gdStore(tokens) {
  const dir = await _mkdtemp(_path.join(_os.tmpdir(), 'gd-cred-'));
  await _writeFile(_path.join(dir, 'gdrive.json'), JSON.stringify(tokens));
  return dir;
}
async function gdAdapter(dir) {
  const a = new GoogleDriveAdapter();
  await a.initialize({ client_id: 'c', client_secret: 's', root_folder_id: 'r' }, dir);
  return a;
}

test('credential lock (bug c1a2): two refreshes at once call Google once, and both end with the new token', async () => {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'r1', expiry_date: Date.now() - 1000 });
  let calls = 0;
  const fakeRefresh = async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return { credentials: { access_token: 'a2', expiry_date: Date.now() + 3600_000 } }; };
  try {
    const [x, y] = [await gdAdapter(dir), await gdAdapter(dir)];
    x.oauth2Client.refreshAccessToken = fakeRefresh; y.oauth2Client.refreshAccessToken = fakeRefresh;
    await Promise.all([x._refreshToken(), y._refreshToken()]);
    assert.equal(calls, 1, 'the second process must reuse the first refresh');
    assert.equal(x.tokens.access_token, 'a2'); assert.equal(y.tokens.access_token, 'a2');
    const disk = JSON.parse(await _readFile(_path.join(dir, 'gdrive.json'), 'utf-8'));
    assert.equal(disk.access_token, 'a2'); assert.equal(disk.refresh_token, 'r1', 'refresh_token kept');
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

test('credential write (bug c1a2): a locked write keeps the refresh_token and never replaces a newer access token on disk', async () => {
  const later = Date.now() + 7200_000;
  const dir = await gdStore({ access_token: 'newer', refresh_token: 'r1', expiry_date: later });
  try {
    const a = await gdAdapter(dir);
    await a._writeCredential({ access_token: 'older', expiry_date: Date.now() + 60_000 });
    const disk = JSON.parse(await _readFile(_path.join(dir, 'gdrive.json'), 'utf-8'));
    assert.equal(disk.refresh_token, 'r1'); assert.equal(disk.access_token, 'newer'); assert.equal(disk.expiry_date, later);
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

test('rejected sign-in (bug c1a2): invalid_grant stays reason expired, with a plain sign-in-again message and Google\'s text kept', async () => {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'bad', expiry_date: Date.now() - 1000 });
  try {
    const a = await gdAdapter(dir);
    a.oauth2Client.refreshAccessToken = async () => { const e = new Error('invalid_grant'); e.response = { data: { error: 'invalid_grant' } }; throw e; };
    await assert.rejects(() => a._refreshToken(), (e) => e.code === 'NOT_AUTHENTICATED' && e.details.refresh_reason === 'expired'
      && /Sign in again on this computer/.test(e.message) && /Never copy your sign-in/.test(e.message) && /Google: invalid_grant/.test(e.details.refresh_detail));
    const st = await a.getAuthStatus();
    assert.equal(st.reason, 'expired'); assert.match(st.detail, /Sign in again on this computer/);
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

// ─── Review fixes (bug c1a2, Bill 11/18): refresh-skip rule and the credential-lock timeout ───

import { CredentialLockBusyError } from './gdrive.js';

test('refresh after a 401 (bug c1a2 review): a rejected but unexpired token on disk is refreshed, not reused', async () => {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'r1', expiry_date: Date.now() + 3600_000 });
  let calls = 0;
  try {
    const a = await gdAdapter(dir);
    a.oauth2Client.refreshAccessToken = async () => { calls++; return { credentials: { access_token: 'a2', expiry_date: Date.now() + 3600_000 } }; };
    const used = [];
    const op = async () => {
      used.push(a.tokens.access_token);
      if (a.tokens.access_token === 'a1') { const e = new Error('Invalid Credentials'); e.code = 401; throw e; }
      return 'ok';
    };
    assert.equal(await a._withAutoRefresh(op), 'ok');
    assert.equal(calls, 1, 'the 401 must lead to a real refresh');
    assert.deepEqual(used, ['a1', 'a2'], 'the retry uses the new token, not the rejected one');
    assert.equal(JSON.parse(await _readFile(_path.join(dir, 'gdrive.json'), 'utf-8')).access_token, 'a2');
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

test('refresh skip (bug c1a2 review): a different, valid token saved by another process is used without calling Google', async () => {
  const dir = await gdStore({ access_token: 'fresh', refresh_token: 'r1', expiry_date: Date.now() + 3600_000 });
  let calls = 0;
  try {
    const a = await gdAdapter(dir);
    a.tokens = { ...a.tokens, access_token: 'old-held', expiry_date: Date.now() - 1000 };
    a.oauth2Client.refreshAccessToken = async () => { calls++; return { credentials: { access_token: 'x', expiry_date: Date.now() + 3600_000 } }; };
    await a._refreshToken();
    assert.equal(calls, 0); assert.equal(a.tokens.access_token, 'fresh');
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

test('lock busy (bug c1a2 review): a credential-lock timeout names the credential lock and is credential_lock_busy, needs_auth false', async () => {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'r1', expiry_date: Date.now() - 1000 });
  let calls = 0;
  try {
    const a = await gdAdapter(dir);
    a.oauth2Client.refreshAccessToken = async () => { calls++; return { credentials: { access_token: 'a2', expiry_date: Date.now() + 3600_000 } }; };
    const lockFile = a._lockFilePath('/.agent-index-credentials');
    await (await import("node:fs/promises")).mkdir(_path.dirname(lockFile), { recursive: true });
    await _writeFile(lockFile, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now() })); // live and fresh
    a._credLockTimeoutMs = 400;
    await assert.rejects(() => a._refreshToken(), (e) => e instanceof CredentialLockBusyError
      && /credential-store lock/.test(e.message) && !/folder lock/.test(e.message) && /do not need to sign in again/.test(e.message));
    const st = await a.getAuthStatus();
    assert.equal(st.authenticated, false); assert.equal(st.reason, 'credential_lock_busy'); assert.equal(st.needs_auth, false);
    assert.equal(calls, 0, 'no refresh without the lock');
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

// ─── Round 1 C02 fix (bug c1a2): a refresh Google rejects inside a data operation ───

import { isRefreshRejection, refreshRejectedError } from './gdrive.js';
import { FileNotFoundError as _FNF } from '@agent-index/filesystem/errors';

function googleRefreshRejection() {
  // What google-auth-library throws when the token endpoint rejects the refresh token.
  const e = new Error('invalid_grant');
  e.response = { status: 400, statusText: 'Bad Request', config: { url: 'https://oauth2.googleapis.com/token' },
    data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } };
  return e;
}

test('C02 (bug c1a2): read, list and stat with a silently refreshed, rejected sign-in report NOT_AUTHENTICATED / expired with the plain message', async () => {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'r1', expiry_date: 1 });
  try {
    const a = await gdAdapter(dir);
    let attempts = 0;
    // The silent refresh inside the API call (not _refreshToken) is the path the round-1 test hit.
    a.oauth2Client.refreshTokenNoCache = async () => { attempts++; throw googleRefreshRejection(); };
    for (const [op, arg] of [['list', 'id:abc123'], ['read', 'id:abc123/x.md'], ['stat', '/shared']]) {
      await assert.rejects(() => a[op](arg), (e) => e.code === 'NOT_AUTHENTICATED' && e.details.reason === 'expired'
        && e.details.refresh_reason === 'expired' && e.details.needs_auth === true
        && /Sign in again on this computer/.test(e.message) && /Never copy your sign-in/.test(e.message)
        && /Google: invalid_grant/.test(e.details.refresh_detail), `${op} should report an expired sign-in`);
    }
    assert.ok(attempts >= 3, 'each operation tried the silent refresh');
  } finally { await _rm(dir, { recursive: true, force: true }); }
});

test('C02 (bug c1a2): only a rejected refresh is mapped; other errors are unchanged', () => {
  assert.equal(isRefreshRejection(googleRefreshRejection()), true);
  assert.equal(isRefreshRejection(new Error('socket hang up')), false);
  const notFound = new _FNF('/x');
  assert.equal(isRefreshRejection(notFound), false);
  const a = new GoogleDriveAdapter();
  assert.throws(() => a._handleDriveError({ code: 404, message: 'File not found' }, '/x'), (e) => e.code === 'FILE_NOT_FOUND');
  assert.throws(() => a._handleDriveError({ code: 400, message: 'Invalid Value' }, '/x'), (e) => e.code === 'BACKEND_ERROR');
  assert.throws(() => a._handleDriveError(googleRefreshRejection(), '/x'), (e) => e.code === 'NOT_AUTHENTICATED' && e.details.reason === 'expired');
  const wrapped = refreshRejectedError(googleRefreshRejection());
  assert.equal(wrapped.details.needs_auth, true);
});

// ─── 2.13.0 (core 4.3.0 part A §3.2, G1): needs_auth on every not-signed-in answer ───

test('G1: getAuthStatus with no credential → needs_auth true', async () => {
  const a = new GoogleDriveAdapter();
  const s = await a.getAuthStatus();
  assert.equal(s.authenticated, false);
  assert.equal(s.reason, 'no_credential');
  assert.equal(s.needs_auth, true);
});

test('G1: an expired token with no refresh token → reason expired, needs_auth true', async () => {
  const a = authAdapter(async () => { throw new Error('unused'); });
  delete a.tokens.refresh_token;
  const s = await a.getAuthStatus();
  assert.equal(s.reason, 'expired');
  assert.equal(s.needs_auth, true);
});

test('G1: a network failure during renewal → network_error, needs_auth false', async () => {
  const s = await authAdapter(async () => { throw errWith({ message: 'getaddrinfo ENOTFOUND', code: 'ENOTFOUND' }); }).getAuthStatus();
  assert.equal(s.reason, 'network_error');
  assert.equal(s.needs_auth, false);
});

test('G1: invalid_grant during renewal → expired, needs_auth true', async () => {
  const s = await authAdapter(async () => {
    throw errWith({ message: 'invalid_grant', response: { status: 400, data: { error: 'invalid_grant' } } });
  }).getAuthStatus();
  assert.equal(s.reason, 'expired');
  assert.equal(s.needs_auth, true);
});

test('G1 (A2): a 503 from the token endpoint → network_error, needs_auth false', async () => {
  const s = await authAdapter(async () => {
    throw errWith({ message: 'Service Unavailable', response: { status: 503, data: {} } });
  }).getAuthStatus();
  assert.equal(s.reason, 'network_error');
  assert.equal(s.needs_auth, false);
});

test('G1: NOT_AUTHENTICATED from _refreshToken carries the classified reason, not the message', async () => {
  const a = authAdapter(async () => { throw errWith({ message: 'socket hang up', code: 'ECONNRESET' }); });
  await assert.rejects(() => a._refreshToken(), (e) => e.code === 'NOT_AUTHENTICATED'
    && e.details.reason === 'network_error' && e.details.refresh_reason === 'network_error'
    && e.details.needs_auth === false && /Token refresh failed \(network_error\): socket hang up/.test(e.message));
});

// ─── Review round 1, finding 6: the Q6 verbose line and the classifyRefreshError re-export ───

import * as _fsLib from '@agent-index/filesystem';
import { classifyRefreshError as _reexported } from './gdrive.js';

test('classifyRefreshError (finding 6): the adapter re-exports the shared library function itself', () => {
  assert.equal(_reexported, _fsLib.classifyRefreshError);
});

async function refreshWithVerbose(credentials) {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'SECRET-R1', expiry_date: Date.now() - 1000 });
  const prevEnv = process.env.AIFS_VERBOSE;
  const realWrite = process.stderr.write;
  let err = '';
  try {
    const a = await gdAdapter(dir);
    a.oauth2Client.refreshAccessToken = async () => ({ credentials });
    process.env.AIFS_VERBOSE = '1';
    process.stderr.write = (chunk) => { err += String(chunk); return true; };
    try { await a._refreshToken(); } finally { process.stderr.write = realWrite; }
    return err;
  } finally {
    process.stderr.write = realWrite;
    if (prevEnv === undefined) delete process.env.AIFS_VERBOSE; else process.env.AIFS_VERBOSE = prevEnv;
    await _rm(dir, { recursive: true, force: true });
  }
}

test('_refreshToken (finding 6): AIFS_VERBOSE=1 prints whether a refresh token came back, never the token', async () => {
  const no = await refreshWithVerbose({ access_token: 'SECRET-A2', expiry_date: Date.now() + 3600_000 });
  assert.match(no, /aifs: refresh: refresh_token returned: no/);
  assert.doesNotMatch(no, /SECRET-/);
  const yes = await refreshWithVerbose({ access_token: 'SECRET-A3', refresh_token: 'SECRET-R2', expiry_date: Date.now() + 3600_000 });
  assert.match(yes, /aifs: refresh: refresh_token returned: yes/);
  assert.doesNotMatch(yes, /SECRET-/);
});

// ─── writeFileAtomic: the credential file is replaced atomically (cp-05, bug 20261229-8d20ea22-233425-bd56) ───
// AW-1..AW-7 are the same in the gdrive and onedrive adapters (03g §2.3).

import { writeFileAtomic as _wfa, ATOMIC_RENAME_RETRY_MS as _AW_RETRY_MS } from './gdrive.js';
import * as _awFs from 'node:fs/promises';
import { spawn as _awSpawn } from 'node:child_process';
import _awPath from 'node:path';
import _awOs from 'node:os';

const _AW_IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const _awTmpLeft = async (dir) => (await _awFs.readdir(dir)).filter((n) => n.endsWith('.tmp'));
const _awErr = (code) => Object.assign(new Error(`${code}: rename`), { code });
async function _awDir() { return _awFs.mkdtemp(_awPath.join(_awOs.tmpdir(), 'aw-')); }

test('AW-1 writeFileAtomic: writes the text, creates the parent folder, leaves no *.tmp', async () => {
  const root = await _awDir();
  try {
    const dir = _awPath.join(root, 'a', 'b');
    const target = _awPath.join(dir, 'cred.json');
    await _wfa(target, '{"x":1}');
    assert.equal(await _awFs.readFile(target, 'utf-8'), '{"x":1}');
    assert.deepEqual(await _awTmpLeft(dir), []);
  } finally { await _awFs.rm(root, { recursive: true, force: true }); }
});

test('AW-2 writeFileAtomic: replaces an existing file and keeps its mode', { skip: process.platform === 'win32' && 'POSIX modes only' }, async () => {
  const dir = await _awDir();
  try {
    const target = _awPath.join(dir, 'cred.json');
    await _awFs.writeFile(target, 'old');
    await _awFs.chmod(target, 0o640);
    await _wfa(target, 'new');
    assert.equal(await _awFs.readFile(target, 'utf-8'), 'new');
    assert.equal((await _awFs.stat(target)).mode & 0o777, 0o640);
    assert.deepEqual(await _awTmpLeft(dir), []);
  } finally { await _awFs.rm(dir, { recursive: true, force: true }); }
});

const _AW_READER = `
const fs = require('node:fs');
const [target, stop] = process.argv.slice(1);
let reads = 0, empty = 0, bad = 0, firstBad = null;
process.stdout.write('ready\\n');
while (!fs.existsSync(stop)) {
  let t;
  try { t = fs.readFileSync(target, 'utf-8'); } catch (e) { bad++; firstBad = firstBad || e.code; continue; }
  reads++;
  if (t.length === 0) { empty++; continue; }
  try { JSON.parse(t); } catch { bad++; firstBad = firstBad || t.length; }
}
process.stdout.write(JSON.stringify({ reads, empty, bad, firstBad }) + '\\n');
`;

test('AW-3 writeFileAtomic: a reader in another process never sees an empty or half-written file over 300 writes', { skip: process.platform === 'win32' && 'Windows: a reader can make the rename fail (risk 3); covered by AW-4 / AW-5' }, async () => {
  const dir = await _awDir();
  try {
    const target = _awPath.join(dir, 'cred.json');
    const stop = _awPath.join(dir, 'stop');
    await _awFs.writeFile(target, JSON.stringify({ n: -1 }));
    const child = _awSpawn(process.execPath, ['-e', _AW_READER, target, stop], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const done = new Promise((resolve) => child.on('close', resolve));
    while (!out.includes('ready')) await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 300; i++) {
      const size = 100 + Math.floor(Math.random() * (64 * 1024 - 100));
      await _wfa(target, JSON.stringify({ n: i, pad: 'x'.repeat(size) }));
    }
    await _awFs.writeFile(stop, '');
    await done;
    const r = JSON.parse(out.trim().split('\n').pop());
    assert.ok(r.reads > 0, 'the reader read the file');
    assert.equal(r.empty, 0, `empty reads: ${JSON.stringify(r)}`);
    assert.equal(r.bad, 0, `unparseable reads: ${JSON.stringify(r)}`);
    assert.equal(JSON.parse(await _awFs.readFile(target, 'utf-8')).n, 299);
    assert.deepEqual(await _awTmpLeft(dir), []);
  } finally { await _awFs.rm(dir, { recursive: true, force: true }); }
});

test('AW-4 writeFileAtomic (win32): a rename failing EPERM twice is retried and the file is written (3 calls)', async () => {
  const dir = await _awDir();
  try {
    const target = _awPath.join(dir, 'cred.json');
    await _awFs.writeFile(target, 'old');
    let calls = 0;
    const renameHook = async (from, to) => { calls++; if (calls <= 2) throw _awErr('EPERM'); return _awFs.rename(from, to); };
    await _wfa(target, 'new', { rename: renameHook, platform: 'win32' });
    assert.equal(calls, 3);
    assert.equal(await _awFs.readFile(target, 'utf-8'), 'new');
    assert.deepEqual(await _awTmpLeft(dir), []);
  } finally { await _awFs.rm(dir, { recursive: true, force: true }); }
});

test('AW-5 writeFileAtomic (win32): a rename always EBUSY throws EBUSY after 6 calls, target unchanged, tmp removed', async () => {
  const dir = await _awDir();
  try {
    const target = _awPath.join(dir, 'cred.json');
    await _awFs.writeFile(target, 'old');
    let calls = 0;
    const renameHook = async () => { calls++; throw _awErr('EBUSY'); };
    const t0 = Date.now();
    await assert.rejects(() => _wfa(target, 'new', { rename: renameHook, platform: 'win32' }), (e) => e.code === 'EBUSY');
    assert.equal(calls, 6);
    assert.equal(_AW_RETRY_MS.length, 5);
    assert.ok(Date.now() - t0 >= 550, 'waited through the retries');
    assert.equal(await _awFs.readFile(target, 'utf-8'), 'old');
    assert.deepEqual(await _awTmpLeft(dir), [], 'the tmp file was unlinked');
  } finally { await _awFs.rm(dir, { recursive: true, force: true }); }
});

test('AW-6 writeFileAtomic: a read-only target in a writable folder fails EACCES / EPERM and is unchanged', { skip: _AW_IS_ROOT && 'root ignores file modes' }, async () => {
  const dir = await _awDir();
  const target = _awPath.join(dir, 'cred.json');
  try {
    await _awFs.writeFile(target, 'old');
    await _awFs.chmod(target, 0o444); // on Windows: the read-only attribute
    await assert.rejects(() => _wfa(target, 'new'), (e) => e.code === 'EACCES' || e.code === 'EPERM');
    assert.equal(await _awFs.readFile(target, 'utf-8'), 'old');
    assert.deepEqual(await _awTmpLeft(dir), []);
  } finally { await _awFs.chmod(target, 0o644).catch(() => {}); await _awFs.rm(dir, { recursive: true, force: true }); }
});

test('AW-7 writeFileAtomic (linux): a failed rename is not retried and leaves the old file byte-identical', async () => {
  const dir = await _awDir();
  try {
    const target = _awPath.join(dir, 'cred.json');
    const old = Buffer.from('{"access_token":"old","refresh_token":"r"}\n');
    await _awFs.writeFile(target, old);
    let calls = 0;
    const renameHook = async () => { calls++; throw _awErr('EPERM'); };
    await assert.rejects(() => _wfa(target, '{"access_token":"new"}', { rename: renameHook, platform: 'linux' }), (e) => e.code === 'EPERM');
    assert.equal(calls, 1);
    assert.ok((await _awFs.readFile(target)).equals(old));
    assert.deepEqual(await _awTmpLeft(dir), []);
  } finally { await _awFs.rm(dir, { recursive: true, force: true }); }
});

test('GC-1 (cp-05): after a refresh and after a fresh sign-in, gdrive.json parses, holds the new token, and no gdrive.json.*.tmp remains', async () => {
  const dir = await gdStore({ access_token: 'a1', refresh_token: 'r1', expiry_date: Date.now() - 1000 });
  const tmpLeft = async () => (await _awFs.readdir(dir)).filter((n) => /^gdrive\.json\..*\.tmp$/.test(n));
  try {
    const a = await gdAdapter(dir);
    a.oauth2Client.refreshAccessToken = async () => ({ credentials: { access_token: 'a2', expiry_date: Date.now() + 3600_000 } });
    await a._refreshToken();
    let disk = JSON.parse(await _readFile(_path.join(dir, 'gdrive.json'), 'utf-8'));
    assert.equal(disk.access_token, 'a2'); assert.equal(disk.refresh_token, 'r1');
    assert.deepEqual(await tmpLeft(), []);

    const b = await gdAdapter(dir);
    b.oauth2Client.getToken = async () => ({ tokens: { access_token: 'a3', refresh_token: 'r3', expiry_date: Date.now() + 3600_000 } });
    b._getUserEmail = async () => 'me@example.com';
    await b.withCredentialLock(() => b.exchangeCode({ code: '4/abc', code_verifier: 'V' }));
    disk = JSON.parse(await _readFile(_path.join(dir, 'gdrive.json'), 'utf-8'));
    assert.equal(disk.access_token, 'a3'); assert.equal(disk.refresh_token, 'r3');
    assert.deepEqual(await tmpLeft(), []);
  } finally { await _rm(dir, { recursive: true, force: true }); }
});
