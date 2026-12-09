// gdrive 2.13.0 write safety (core 4.3.0 technical design part E §3.1–§3.7, §3.13 GW-*):
// guarded writes checked afterwards and restored, trashed files, no second file on a missed
// lookup, guarded rewrites, 0-byte overwrite, refused creates. A stub Drive
// (test-fixtures/drive-stub.mjs) keeps files and a revision list per file; hooks inject a
// foreign write at a chosen moment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { drive as driveApi } from '@googleapis/drive';
import { createTrace } from '@agent-index/filesystem';
import { GoogleDriveAdapter, PROC_NONCE, lockIsBreakable } from './gdrive.js';
import { createDriveStub, driveError, FOLDER } from '../test-fixtures/drive-stub.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MARK = '\n<!-- AIFS:FILE-END -->\n';

async function setup({ connection = {} } = {}) {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), 'gd-write-'));
  const stub = createDriveStub();
  const a = adapterOn(stub, lockDir, connection);
  return { a, stub, lockDir, done: () => rm(lockDir, { recursive: true, force: true }) };
}

function adapterOn(stub, lockDir, connection = {}) {
  const a = new GoogleDriveAdapter();
  a.connection = connection;
  a.tokens = { access_token: 'SECRET-TOKEN-VALUE' };
  a.drive = stub.drive;
  a._lockDir = lockDir;
  a._sleep = async () => {};
  a.pathCache.set('/', { id: 'root', mimeType: FOLDER });
  return a;
}

async function captureStderr(fn) {
  const orig = process.stderr.write;
  let text = '';
  process.stderr.write = (s, ...rest) => { text += String(s); return true; };
  try {
    const value = await fn();
    return { value, text };
  } catch (error) {
    return { error, text };
  } finally {
    process.stderr.write = orig;
  }
}

const stateGets = (stub) => stub.calls.filter((c) => c.op === 'files.get' && /trashed/.test(c.params.fields || '')).length;
const opsOrder = (stub) => stub.calls.map((c) => (c.op === 'files.get'
  ? (c.params.alt === 'media' ? 'files.get(media)' : `files.get(${c.params.fields})`)
  : c.op === 'revisions.get' ? (c.params.alt === 'media' ? 'revisions.get(media)' : 'revisions.get') : c.op));

// ─── §3.2 guarded writes ──────────────────────────────────────────────

test('GW-1 guarded, no race: one state check, one upload, one revisions.list; success without guard_check', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    const res = await t.a.write('/doc.md', 'v2', { ifRevision: rev });
    assert.equal(res.revision, t.stub.head(F).id);
    assert.equal(res.guard_check, undefined);
    assert.equal(stateGets(t.stub), 1);
    assert.equal(t.stub.count('files.update'), 1);
    assert.equal(t.stub.count('revisions.list'), 1);
    assert.equal(t.stub.headText(F), 'v2');
  } finally { await t.done(); }
});

test('GW-2 guarded, head moved before the check: REVISION_CONFLICT before_write, no upload', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const old = t.stub.head(F).id;
    t.stub.foreignWrite(F, 'v1b');
    await assert.rejects(() => t.a.write('/doc.md', 'v2', { ifRevision: old }), (e) => {
      assert.equal(e.code, 'REVISION_CONFLICT');
      assert.equal(e.details.stage, 'before_write');
      return true;
    });
    assert.equal(t.stub.count('files.update'), 0);
  } finally { await t.done(); }
});

test('GW-3 a foreign revision lands between the check and the upload: it is put back; after_write, restored true', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    let X;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) X = t.stub.foreignWrite(F, 'theirs', 'x@example.com'); };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.equal(e.code, 'REVISION_CONFLICT');
      assert.equal(e.details.stage, 'after_write');
      assert.equal(e.details.restored, true);
      assert.equal(e.details.our_write_current, false);
      assert.equal(e.details.other_revision, X);
      assert.equal(e.details.actual_revision, t.stub.head(F).id);
      assert.equal(e.details.restored_revision, t.stub.head(F).id);
      assert.match(e.message, /its version has been put back/);
      return true;
    });
    assert.equal(t.stub.headText(F), 'theirs');
    assert.ok(t.stub.file(F).revisions.find((r) => r.id === X).keepForever, 'X pinned');
  } finally { await t.done(); }
});

test('GW-4 as GW-3, downloading the other version fails: not restored, restore_error, X pinned, message names X and Manage versions', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    let X;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) X = t.stub.foreignWrite(F, 'theirs'); };
    t.stub.hooks['revisions.get'] = (p) => { if (p.alt === 'media') throw driveError(500, 'backendError'); };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.equal(e.details.restored, false);
      assert.ok(e.details.restore_error);
      assert.equal(e.details.our_write_current, true);
      assert.match(e.message, new RegExp(X));
      assert.match(e.message, /Manage versions/);
      assert.match(e.message, /Don't make your change again/);
      return true;
    });
    assert.ok(t.stub.calls.some((c) => c.op === 'revisions.update' && c.params.revisionId === X && c.params.requestBody.keepForever === true));
    assert.equal(t.stub.headText(F), 'ours');
  } finally { await t.done(); }
});

test('GW-5 another revision lands after ours before the restore: no restore upload; changed_again, restored false', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) t.stub.foreignWrite(F, 'theirs'); };
    t.stub.hooks['revisions.get'] = (p) => { if (p.alt === 'media') t.stub.foreignWrite(F, 'newer'); };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.equal(e.details.reason, 'changed_again');
      assert.equal(e.details.restored, false);
      assert.equal(e.details.our_write_current, null);
      assert.match(e.message, /may already be in the file; read it/);
      return true;
    });
    assert.equal(t.stub.count('files.update'), 1);
    assert.equal(t.stub.headText(F), 'newer');
  } finally { await t.done(); }
});

test('GW-4b the restore head read throws: head_unreadable, our_write_current null; every foreign revision pinned', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    let X;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) X = t.stub.foreignWrite(F, 'theirs'); };
    t.stub.hooks['files.get'] = (p) => { if (p.fields === 'headRevisionId, md5Checksum, mimeType') throw driveError(500, 'backendError'); };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.equal(e.details.reason, 'head_unreadable');
      assert.equal(e.details.our_write_current, null);
      assert.equal(e.details.restored, false);
      return true;
    });
    assert.ok(t.stub.file(F).revisions.find((r) => r.id === X).keepForever);
  } finally { await t.done(); }
});

test('GW-6 the listing never shows our revision (all retries): success with guard_check unconfirmed and a stderr warning, never a conflict', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.stub.hooks['revisions.list'] = (p) => ({ data: { revisions: t.stub.file(F).revisions.slice(0, 1).map(({ b64, ...r }) => r) } });
    const { value, text } = await captureStderr(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }));
    assert.equal(value.guard_check, 'unconfirmed');
    assert.match(text, /aifs: warning: write to \/doc\.md done, but the conflict check couldn't be confirmed \(Drive's revision history didn't show it yet\)/);
    assert.equal(t.stub.count('revisions.list'), 4);
  } finally { await t.done(); }
});

test('GW-6b revisions.list throws 500 / 403 / network after the upload: success with guard_check unconfirmed; never BACKEND_ERROR or ACCESS_DENIED', async () => {
  for (const mk of [() => driveError(500, 'backendError'), () => driveError(403, 'insufficientFilePermissions'), () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]) {
    const t = await setup();
    try {
      const F = t.stub.addFile('doc.md', 'root', 'v1');
      const rev = t.stub.head(F).id;
      t.stub.hooks['revisions.list'] = () => { throw mk(); };
      const { value, error, text } = await captureStderr(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }));
      assert.equal(error, undefined, String(error));
      assert.equal(value.guard_check, 'unconfirmed');
      assert.match(text, /Drive's revision history couldn't be read/);
      assert.equal(t.stub.headText(F), 'ours');
    } finally { await t.done(); }
  }
});

test('GW-7 the checked revision is listed under another id with the same md5 (coalesced): success', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.stub.hooks['revisions.list'] = () => ({ data: { revisions: t.stub.file(F).revisions.map(({ b64, ...r }) => (r.id === rev ? { ...r, id: 'coalesced' } : r)) } });
    const res = await t.a.write('/doc.md', 'ours', { ifRevision: rev });
    assert.equal(res.guard_check, undefined);
    assert.equal(t.stub.headText(F), 'ours');
  } finally { await t.done(); }
});

test('GW-8 / GW-8b the restore succeeds but a save slipped in before it: restored uncertain; the slipped revision and ours pinned and named', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    let X; let Z;
    t.stub.hooks['files.update'] = (p, n) => {
      if (n === 1) X = t.stub.foreignWrite(F, 'theirs');
      if (n === 2) Z = t.stub.foreignWrite(F, 'slipped');
    };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.equal(e.details.restored, 'uncertain');
      assert.equal(e.details.our_write_current, false);
      assert.deepEqual(e.details.overwritten_revisions.map((r) => r.id), [Z]);
      assert.equal(e.details.other_revision, X);
      assert.match(e.message, new RegExp(Z));
      assert.match(e.message, /read them and merge/);
      const ours = e.details.our_revision;
      assert.ok(t.stub.file(F).revisions.find((r) => r.id === ours).keepForever, 'ours pinned');
      return true;
    });
    assert.ok(t.stub.file(F).revisions.find((r) => r.id === Z).keepForever, 'slipped pinned');
  } finally { await t.done(); }
});

test('GW-26 two foreign revisions between the checked one and ours: both pinned and named; the last one restored', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    let X1; let X2;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) { X1 = t.stub.foreignWrite(F, 'theirs-1'); X2 = t.stub.foreignWrite(F, 'theirs-2'); } };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.deepEqual(e.details.other_revisions.map((r) => r.id), [X1, X2]);
      assert.equal(e.details.other_revision, X2);
      assert.equal(e.details.restored, true);
      return true;
    });
    assert.equal(t.stub.headText(F), 'theirs-2');
    for (const id of [X1, X2]) assert.ok(t.stub.file(F).revisions.find((r) => r.id === id).keepForever);
  } finally { await t.done(); }
});

test('GW-27 a foreign revision inside our run (a rewrite raced): conflict; pinned and listed', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.json', 'root', '{"a":0}');
    const rev = t.stub.head(F).id;
    t.stub.tear = { mode: 'short', times: 1 };
    let X;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 2) X = t.stub.foreignWrite(F, '{"theirs":1}'); };
    await assert.rejects(() => t.a.write('/doc.json', '{"ours":12345}', { ifRevision: rev }), (e) => {
      assert.equal(e.details.stage, 'after_write');
      assert.ok(e.details.other_revisions.some((r) => r.id === X));
      assert.equal(e.details.other_revision, X);
      return true;
    });
    assert.ok(t.stub.file(F).revisions.find((r) => r.id === X).keepForever);
  } finally { await t.done(); }
});

test('GW-28 restore order: the other version is downloaded before the head read, and the upload is the next call after it', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) t.stub.foreignWrite(F, 'theirs'); };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }));
    const ops = opsOrder(t.stub);
    const dl = ops.indexOf('revisions.get(media)');
    const headRead = ops.indexOf('files.get(headRevisionId, md5Checksum, mimeType)');
    assert.ok(dl >= 0 && headRead > dl, ops.join(' > '));
    assert.equal(ops[headRead + 1], 'files.update');
  } finally { await t.done(); }
});

test('GW-29 a failed pin is recorded as pin_error; the conflict is still reported', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) t.stub.foreignWrite(F, 'theirs'); };
    t.stub.hooks['revisions.update'] = () => { throw driveError(403, 'cannotModifyRevision'); };
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.equal(e.code, 'REVISION_CONFLICT');
      assert.ok(e.details.pin_error);
      assert.equal(e.details.restored, true);
      return true;
    });
  } finally { await t.done(); }
});

test('GW-30 order: the after-check runs before the size check, and again after the rewrite', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.json', 'root', '{"a":0}');
    const rev = t.stub.head(F).id;
    t.stub.tear = { mode: 'short', times: 1 };
    const res = await t.a.write('/doc.json', '{"ours":12345}', { ifRevision: rev });
    assert.equal(res.revision, t.stub.head(F).id);
    const ops = opsOrder(t.stub).filter((o) => o !== 'files.list');
    const firstUpdate = ops.indexOf('files.update');
    assert.equal(ops[firstUpdate + 1], 'revisions.list');
    assert.equal(ops[firstUpdate + 2], 'files.get(headRevisionId, size, md5Checksum)');
    assert.equal(ops.lastIndexOf('files.update') < ops.lastIndexOf('revisions.list'), true);
    assert.equal(t.stub.count('revisions.list'), 2);
  } finally { await t.done(); }
});

test('GW-5b / GW-38 the other version lacks the end marker this write carries: other_incomplete, not restored, our_write_current true', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', `v1${MARK}`);
    const rev = t.stub.head(F).id;
    let X;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) X = t.stub.foreignWrite(F, 'uploaded on drive.google.com, no marker'); };
    await assert.rejects(() => t.a.write('/doc.md', `ours${MARK}`, { ifRevision: rev }), (e) => {
      assert.equal(e.details.reason, 'other_incomplete');
      assert.equal(e.details.restored, false);
      assert.equal(e.details.our_write_current, true);
      assert.equal(e.details.other_revision, X);
      assert.match(e.message, /Don't make your change again/);
      return true;
    });
    assert.equal(t.stub.count('files.update'), 1, 'no restore upload');
    assert.ok(t.stub.file(F).revisions.find((r) => r.id === X).keepForever);
  } finally { await t.done(); }
});

test('GW-36 the checked revision is not in the listing and nothing before ours has its md5: unconfirmed; no restore, nothing pinned', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) t.stub.foreignWrite(F, 'theirs'); };
    t.stub.hooks['revisions.list'] = () => ({ data: { revisions: t.stub.file(F).revisions.filter((r) => r.id !== rev).map(({ b64, ...r }) => r) } });
    const { value, text } = await captureStderr(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }));
    assert.equal(value.guard_check, 'unconfirmed');
    assert.match(text, /the revision you checked isn't in Drive's history/);
    assert.equal(t.stub.count('revisions.update'), 0);
    assert.equal(t.stub.count('files.update'), 1);
  } finally { await t.done(); }
});

test('GW-37 the checked revision was coalesced and a foreign revision lies after it: only revisions after the md5 match are foreign; the foreign one is restored', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v0');
    const old = t.stub.head(F).id;
    t.stub.foreignWrite(F, 'v1', 'owner@example.com');
    const rev = t.stub.head(F).id;
    let X;
    t.stub.hooks['files.update'] = (p, n) => { if (n === 1) X = t.stub.foreignWrite(F, 'theirs'); };
    t.stub.hooks['revisions.list'] = () => ({ data: { revisions: t.stub.file(F).revisions.map(({ b64, ...r }) => (r.id === rev ? { ...r, id: 'coalesced' } : r)) } });
    await assert.rejects(() => t.a.write('/doc.md', 'ours', { ifRevision: rev }), (e) => {
      assert.deepEqual(e.details.other_revisions.map((r) => r.id), [X]);
      assert.equal(e.details.restored, true);
      return true;
    });
    assert.equal(t.stub.headText(F), 'theirs');
    assert.ok(!t.stub.file(F).revisions.find((r) => r.id === old).keepForever, 'nothing older pinned');
  } finally { await t.done(); }
});

// ─── E2 / §3.3 missing and trashed files ─────────────────────────────

test('GW-9 guarded write to a missing (404), trashed or never-existing file: REVISION_CONFLICT file_missing; nothing created or updated', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('gone.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    t.a.pathCache.set('/cached404.md', { id: 'NOPE', mimeType: 'text/plain' });
    t.stub.trash(F);
    t.a.pathCache.set('/gone.md', { id: F, mimeType: 'text/plain' });
    for (const p of ['/cached404.md', '/gone.md', '/never.md']) {
      await assert.rejects(() => t.a.write(p, 'x', { ifRevision: rev }), (e) => {
        assert.equal(e.code, 'REVISION_CONFLICT');
        assert.equal(e.details.reason, 'file_missing');
        assert.equal(e.details.stage, 'before_write');
        assert.match(e.message, /no longer exists/);
        return true;
      });
    }
    assert.equal(t.stub.count('files.update') + t.stub.count('files.create'), 0);
    assert.equal(t.a.pathCache.has('/gone.md'), false);
  } finally { await t.done(); }
});

test('GW-10 unguarded write to a cached id now in the trash: cache purged, a new file created, the trashed one untouched', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'old bytes');
    t.stub.trash(F);
    t.a.pathCache.set('/doc.md', { id: F, mimeType: 'text/plain' });
    const res = await t.a.write('/doc.md', 'new');
    const fresh = t.stub.named('doc.md').find((f) => f.id !== F);
    assert.ok(fresh);
    assert.equal(t.stub.headText(fresh.id), 'new');
    assert.equal(t.stub.headText(F), 'old bytes');
    assert.equal(t.a.pathCache.get('/doc.md').id, fresh.id);
    assert.equal(res.revision, t.stub.head(fresh.id).id);
  } finally { await t.done(); }
});

test('GW-11 create under a cached parent folder that is in the trash: the parent is re-ensured; nothing created in the trashed folder', async () => {
  const t = await setup();
  try {
    const D = t.stub.addFolder('d');
    t.stub.trash(D);
    t.a.pathCache.set('/d', { id: D, mimeType: FOLDER });
    await t.a.write('/d/new.md', 'x');
    const f = t.stub.named('new.md')[0];
    assert.notEqual(f.parents[0], D);
    const live = t.stub.named('d').find((x) => !x.trashed);
    assert.equal(f.parents[0], live.id);
  } finally { await t.done(); }
});

test('GW-12 unguarded update with a freshly queried id: no extra state check', async () => {
  const t = await setup();
  try {
    t.stub.addFile('doc.md', 'root', 'v1');
    await t.a.write('/doc.md', 'v2');
    assert.equal(stateGets(t.stub), 0);
  } finally { await t.done(); }
});

// ─── §3.4 a missed lookup never creates a second file ────────────────

test('GW-13 the lookup misses (listing lag) but the fresh query under the lock finds the file: update, no create', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    t.stub.hooks['files.list'] = (p, n) => (n === 1 ? { data: { files: [] } } : undefined);
    await t.a.write('/doc.md', 'v2');
    assert.equal(t.stub.count('files.create'), 0);
    assert.equal(t.stub.headText(F), 'v2');
  } finally { await t.done(); }
});

test('GW-14 a create whose post-check finds a second same-named file: DUPLICATE_FILE with ours and others; the cache holds the oldest', async () => {
  const t = await setup();
  try {
    let other;
    t.stub.after['files.create'] = () => { other = t.stub.addFile('new.md', 'root', 'theirs', { createdTime: '2020-01-01T00:00:00.000Z' }); };
    await assert.rejects(() => t.a.write('/new.md', 'ours'), (e) => {
      assert.equal(e.code, 'DUPLICATE_FILE');
      assert.deepEqual(e.details.others, [other]);
      assert.notEqual(e.details.ours, other);
      assert.equal(e.details.folder, '/');
      return true;
    });
    assert.equal(t.a.pathCache.get('/new.md').id, other);
  } finally { await t.done(); }
});

test('GW-15 two same-named files already exist: the oldest is written; duplicates in the result; stderr warning; no error', async () => {
  const t = await setup();
  try {
    const A = t.stub.addFile('doc.md', 'root', 'a', { createdTime: '2020-01-01T00:00:00.000Z' });
    const B = t.stub.addFile('doc.md', 'root', 'b', { createdTime: '2021-01-01T00:00:00.000Z' });
    // Through the create-or-adopt path (the first lookup misses).
    t.stub.hooks['files.list'] = (p, n) => (n === 1 ? { data: { files: [] } } : undefined);
    const { value, text } = await captureStderr(() => t.a.write('/doc.md', 'new'));
    assert.deepEqual(value.duplicates, [B]);
    assert.match(text, /aifs: warning: \/ holds 2 files named doc\.md; wrote the oldest \(F\d+\)/);
    assert.equal(t.stub.headText(A), 'new');
    assert.equal(t.stub.headText(B), 'b');
    // Through plain resolution: the oldest is resolved, with the resolution warning.
    const t2 = await setup();
    try {
      const A2 = t2.stub.addFile('doc.md', 'root', 'a', { createdTime: '2020-01-01T00:00:00.000Z' });
      t2.stub.addFile('doc.md', 'root', 'b', { createdTime: '2021-01-01T00:00:00.000Z' });
      const r2 = await captureStderr(() => t2.a.write('/doc.md', 'new'));
      assert.equal(t2.stub.headText(A2), 'new');
      assert.match(r2.text, /holds more than one item named doc\.md; using the oldest/);
    } finally { await t2.done(); }
  } finally { await t.done(); }
});

test('GW-16 two concurrent write()s of one new path in one process: exactly one files.create', async () => {
  const t = await setup();
  try {
    t.stub.hooks['files.create'] = async () => { await new Promise((r) => setTimeout(r, 50)); };
    const b = adapterOn(t.stub, t.lockDir);
    await Promise.all([t.a.write('/new.md', 'one'), b.write('/new.md', 'two')]);
    assert.equal(t.stub.count('files.create'), 1);
    assert.equal(t.stub.named('new.md').length, 1);
  } finally { await t.done(); }
});

test('GW-16 two child processes sharing a lock folder and a Drive: exactly one files.create', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gd-write-proc-'));
  try {
    const lockDir = path.join(dir, 'locks');
    const stateFile = path.join(dir, 'drive.json');
    const s = createDriveStub({ stateFile });
    s.state(); // empty store
    await writeFile(stateFile, JSON.stringify({ seq: 0, clock: Date.parse('2026-01-01T00:00:00Z'), files: {} }));
    const child = path.join(dir, 'child.mjs');
    await writeFile(child, `
      import { mkdir } from 'node:fs/promises';
      import { GoogleDriveAdapter } from ${JSON.stringify(pathToFileURL(path.join(here, 'gdrive.js')).href)};
      import { createDriveStub, FOLDER } from ${JSON.stringify(pathToFileURL(path.join(here, '..', 'test-fixtures', 'drive-stub.mjs')).href)};
      const [lockDir, stateFile, text] = process.argv.slice(2);
      await mkdir(lockDir, { recursive: true });
      const stub = createDriveStub({ stateFile });
      stub.hooks['files.create'] = async () => { await new Promise((r) => setTimeout(r, 300)); };
      const a = new GoogleDriveAdapter();
      a.connection = {}; a.tokens = { access_token: 't' }; a.drive = stub.drive; a._lockDir = lockDir; a._sleep = async () => {};
      a.pathCache.set('/', { id: 'root', mimeType: FOLDER });
      await a.write('/new.md', text);
      console.log(JSON.stringify({ creates: stub.count('files.create') }));
    `);
    const runChild = (text) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--no-warnings', child, lockDir, stateFile, text], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
    });
    const [r1, r2] = await Promise.all([runChild('one'), runChild('two')]);
    assert.equal(r1.creates + r2.creates, 1);
    const files = Object.values(JSON.parse(await readFile(stateFile, 'utf8')).files).filter((f) => f.name === 'new.md');
    assert.equal(files.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('GW-33 AIFS_TEST_HOOKS=1 + AIFS_TEST_RESOLVE_MISS=1 on an existing file: the fresh query adopts it; no create', async () => {
  const t = await setup();
  const saved = { h: process.env.AIFS_TEST_HOOKS, m: process.env.AIFS_TEST_RESOLVE_MISS };
  try {
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    process.env.AIFS_TEST_HOOKS = '1'; process.env.AIFS_TEST_RESOLVE_MISS = '1';
    const { text } = await captureStderr(() => t.a.write('/doc.md', 'v2'));
    assert.match(text, /aifs: test hook: forcing a lookup miss for \/doc\.md/);
    assert.equal(t.stub.count('files.create'), 0);
    assert.equal(t.stub.headText(F), 'v2');
  } finally {
    for (const [k, v] of [['AIFS_TEST_HOOKS', saved.h], ['AIFS_TEST_RESOLVE_MISS', saved.m]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await t.done();
  }
});

test('GW-32 test hooks need AIFS_TEST_HOOKS=1 and a valid value; the delay is capped at 30 000 ms', async () => {
  const saved = { ...process.env };
  const reset = () => { for (const k of ['AIFS_TEST_HOOKS', 'AIFS_TEST_DELAY_BEFORE_UPLOAD_MS', 'AIFS_TEST_RESOLVE_MISS']) delete process.env[k]; };
  try {
    const a = new GoogleDriveAdapter();
    const slept = [];
    a._sleep = async (ms) => { slept.push(ms); };
    reset(); process.env.AIFS_TEST_HOOKS = '1';
    await a._testHookDelay();
    reset(); process.env.AIFS_TEST_DELAY_BEFORE_UPLOAD_MS = '500';
    await a._testHookDelay();
    assert.deepEqual(slept, []);
    reset(); process.env.AIFS_TEST_HOOKS = '1'; process.env.AIFS_TEST_DELAY_BEFORE_UPLOAD_MS = '40000';
    const { text } = await captureStderr(() => a._testHookDelay());
    assert.deepEqual(slept, [30000]);
    assert.match(text, /aifs: test hook: delaying upload 30000 ms/);
    reset(); process.env.AIFS_TEST_RESOLVE_MISS = '1';
    a.pathCache.set('/x.md', { id: 'X', mimeType: 'text/plain' });
    assert.deepEqual(await a._resolvePathToIdEx('/x.md', { testMiss: true }), { id: 'X', fromCache: true });
    reset(); process.env.AIFS_TEST_HOOKS = 'yes'; process.env.AIFS_TEST_RESOLVE_MISS = '1';
    assert.equal((await a._resolvePathToIdEx('/x.md', { testMiss: true })).id, 'X');
  } finally {
    reset();
    for (const k of ['AIFS_TEST_HOOKS', 'AIFS_TEST_DELAY_BEFORE_UPLOAD_MS', 'AIFS_TEST_RESOLVE_MISS']) if (saved[k] !== undefined) process.env[k] = saved[k];
  }
});

test('GW-31 two same-named files, empty caches, two adapter instances: both resolve to the oldest (orderBy createdTime); stderr warning', async () => {
  const t = await setup();
  try {
    const A = t.stub.addFile('doc.md', 'root', 'a', { createdTime: '2020-01-01T00:00:00.000Z' });
    t.stub.addFile('doc.md', 'root', 'b', { createdTime: '2021-01-01T00:00:00.000Z' });
    const b = adapterOn(t.stub, t.lockDir);
    const r1 = await captureStderr(() => t.a._resolvePathToId('/doc.md'));
    const r2 = await captureStderr(() => b._resolvePathToId('/doc.md'));
    assert.equal(r1.value, A); assert.equal(r2.value, A);
    assert.match(r1.text, /holds more than one item named doc\.md; using the oldest \(/);
    const q = t.stub.calls.find((c) => c.op === 'files.list');
    assert.equal(q.params.orderBy, 'createdTime');
    assert.equal(q.params.pageSize, 2);
  } finally { await t.done(); }
});

// ─── released marker, carry-forward, heartbeat (§3.4 rounds 4–8) ─────

async function lockInfo(a, p) {
  // A heartbeat rewrite may be in progress (the file briefly empty): read again.
  for (let k = 0; ; k++) {
    try { return JSON.parse(await readFile(a._lockFilePath(p), 'utf8')); } catch (e) {
      if (k >= 20) throw e;
      await new Promise((r) => setTimeout(r, 2));
    }
  }
}

test('GW-40b / GW-40d three holders: A creates and leaves created_id; B adopts by marker (listing lag) and carries it with A\'s ts; C adopts by id too; one file', async () => {
  const t = await setup();
  try {
    await t.a.write('/new.md', 'from A');
    const F = t.stub.named('new.md')[0].id;
    const markerA = await lockInfo(t.a, '/new.md');
    assert.equal(markerA.released, true); assert.equal(markerA.created_id, F); assert.equal(markerA.path, '/new.md');
    // The listing lags: B and C don't see the file.
    t.stub.hooks['files.list'] = (p) => (/name = 'new\.md'/.test(p.q) ? { data: { files: [] } } : undefined);
    const B = adapterOn(t.stub, t.lockDir);
    await B.write('/new.md', 'from B');
    const markerB = await lockInfo(B, '/new.md');
    assert.equal(markerB.created_id, F); assert.equal(markerB.path, '/new.md'); assert.equal(markerB.ts, markerA.ts);
    const C = adapterOn(t.stub, t.lockDir);
    await C.write('/new.md', 'from C');
    assert.equal(t.stub.count('files.create'), 1);
    assert.equal(t.stub.named('new.md').length, 1);
    assert.equal(t.stub.headText(F), 'from C');
  } finally { await t.done(); }
});

test('GW-40d error row: B throws after taking the lock (5xx on files.get(created_id)); its release keeps A\'s created_id, path and ts; C adopts by id', async () => {
  const t = await setup();
  try {
    await t.a.write('/new.md', 'from A');
    const F = t.stub.named('new.md')[0].id;
    const markerA = await lockInfo(t.a, '/new.md');
    t.stub.hooks['files.list'] = (p) => (/name = 'new\.md'/.test(p.q) ? { data: { files: [] } } : undefined);
    t.stub.hooks['files.get'] = (p) => { if (p.fileId === F && /name, trashed, parents/.test(p.fields)) throw driveError(503, 'backendError'); };
    const B = adapterOn(t.stub, t.lockDir);
    await assert.rejects(() => B.write('/new.md', 'from B'));
    const markerB = await lockInfo(B, '/new.md');
    assert.equal(markerB.released, true);
    assert.equal(markerB.created_id, F); assert.equal(markerB.path, '/new.md'); assert.equal(markerB.ts, markerA.ts);
    delete t.stub.hooks['files.get'];
    const C = adapterOn(t.stub, t.lockDir);
    await C.write('/new.md', 'from C');
    assert.equal(t.stub.count('files.create'), 1);
    assert.equal(t.stub.headText(F), 'from C');
  } finally { await t.done(); }
});

test('GW-40d _acquirePathLockEx: previous only for a released marker; null for a stale or dead holder and for the atomic create', async () => {
  const t = await setup();
  try {
    const lf = t.a._lockFilePath('/p.md');
    let r = await t.a._acquirePathLockEx('/p.md');
    assert.equal(r.previous, null); // atomic create
    await t.a._releasePathLock(r.lockFile, { created_id: 'F9', path: '/p.md' });
    r = await t.a._acquirePathLockEx('/p.md');
    assert.equal(r.previous.created_id, 'F9');
    await t.a._releasePathLock(r.lockFile);
    await writeFile(lf, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now() - 60_000 })); // stale
    r = await t.a._acquirePathLockEx('/p.md');
    assert.equal(r.previous, null);
    await t.a._releasePathLock(r.lockFile);
    await writeFile(lf, JSON.stringify({ pid: 2 ** 22 + 12345, nonce: 'n', ts: Date.now() })); // dead holder
    r = await t.a._acquirePathLockEx('/p.md');
    assert.equal(r.previous, null);
    await t.a._releasePathLock(r.lockFile);
    // _acquirePathLock keeps its string return (folder lock, credential lock).
    const s = await t.a._acquirePathLock('/p.md');
    assert.equal(typeof s, 'string');
    await t.a._releasePathLock(s);
  } finally { await t.done(); }
});

test('GW-40d the folder lock and two credential-lock cycles in one process still work promptly; the credential lock ends released', async () => {
  const t = await setup();
  try {
    await t.a.write('/a/b/c.md', 'x');
    assert.equal(t.stub.named('b').length, 1);
    const t0 = Date.now();
    await t.a._withCredentialLock(async () => {});
    await t.a._withCredentialLock(async () => {});
    assert.ok(Date.now() - t0 < 5000);
    const info = await lockInfo(t.a, '/.agent-index-credentials');
    assert.equal(info.released, true);
  } finally { await t.done(); }
});

test('GW-40c a marker whose file was renamed, and a marker older than 5 minutes, are not adopted', async () => {
  const t = await setup();
  try {
    const X = t.stub.addFile('new.md', 'root', 'x content');
    t.stub.rename(X, 'renamed.md');
    const lf = t.a._lockFilePath('/new.md');
    await writeFile(lf, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now(), released: true, created_id: X, path: '/new.md' }));
    await t.a.write('/new.md', 'fresh');
    assert.equal(t.stub.count('files.create'), 1);
    assert.equal(t.stub.headText(X), 'x content');
    const t2 = await setup();
    try {
      const Y = t2.stub.addFile('new.md', 'root', 'y content');
      t2.stub.hooks['files.list'] = (p) => (/name = 'new\.md'/.test(p.q) ? { data: { files: [] } } : undefined);
      await writeFile(t2.a._lockFilePath('/new.md'), JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now() - 6 * 60_000, released: true, created_id: Y, path: '/new.md' }));
      await t2.a.write('/new.md', 'fresh');
      assert.equal(t2.stub.count('files.create'), 1);
      assert.equal(t2.stub.calls.filter((c) => c.op === 'files.get' && c.params.fileId === Y).length, 0);
      assert.equal(t2.stub.headText(Y), 'y content');
    } finally { await t2.done(); }
  } finally { await t.done(); }
});

test('GW-40 a slow create keeps its lock fresh (heartbeat); a second writer waits and then adopts the created file; one file', async () => {
  // Time is compressed: a 20 ms heartbeat over a 300 ms create stands for 10 s over 45 s.
  const t = await setup();
  try {
    t.a._lockHeartbeatMs = 20;
    const samples = [];
    t.stub.hooks['files.create'] = async () => {
      for (let k = 0; k < 6; k++) {
        await new Promise((r) => setTimeout(r, 50));
        const info = await lockInfo(t.a, '/new.md');
        samples.push({ age: Date.now() - info.ts, breakable: lockIsBreakable(info) });
      }
    };
    const b = adapterOn(t.stub, t.lockDir);
    const first = t.a.write('/new.md', 'one');
    await new Promise((r) => setTimeout(r, 10));
    const second = b.write('/new.md', 'two');
    await Promise.all([first, second]);
    assert.ok(samples.length === 6 && samples.every((s) => s.age < 200 && s.breakable === false), JSON.stringify(samples));
    assert.equal(t.stub.count('files.create'), 1);
    assert.equal(t.stub.named('new.md').length, 1);
  } finally { await t.done(); }
});

test('GW-40 a lock file caught mid-rewrite (empty) is not broken at once: the waiter reads it again first', async () => {
  const t = await setup();
  try {
    const lf = t.a._lockFilePath('/held.md');
    await writeFile(lf, '');
    // The holder finishes its rewrite within one poll and still holds the lock.
    setTimeout(() => { writeFile(lf, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now() })); }, 30);
    setTimeout(() => { writeFile(lf, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now(), released: true })); }, 400);
    const t0 = Date.now();
    const s = await t.a._acquirePathLock('/held.md', 5000);
    assert.ok(Date.now() - t0 >= 350, 'waited for the holder to release');
    await t.a._releasePathLock(s);
  } finally { await t.done(); }
});

// ─── §3.5 rewrites are guarded ──────────────────────────────────────

test('GW-17 size mismatch with the head still ours: the head is read before the rewrite; one rewrite; success', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.json', 'root', '{}');
    t.stub.tear = { mode: 'short', times: 1 };
    const res = await t.a.write('/doc.json', '{"a":1234567}');
    assert.equal(t.stub.count('files.update'), 2);
    const ops = opsOrder(t.stub);
    const u1 = ops.indexOf('files.update'); const u2 = ops.lastIndexOf('files.update');
    assert.ok(ops.slice(u1 + 1, u2).filter((o) => o.startsWith('files.get(headRevisionId')).length >= 2, ops.join(' > '));
    assert.equal(t.stub.headText(F), '{"a":1234567}');
    assert.equal(res.revision, t.stub.head(F).id);
  } finally { await t.done(); }
});

for (const guarded of [true, false]) {
  test(`GW-18 size mismatch, head moved, our revision torn (${guarded ? 'guarded' : 'unguarded'}): no rewrite; ${guarded ? 'REVISION_CONFLICT verify torn_then_superseded' : 'AIFS_WRITE_VERIFY_FAILED superseded_before_retry'}`, async () => {
    const t = await setup();
    try {
      const F = t.stub.addFile('doc.json', 'root', '{}');
      const rev = t.stub.head(F).id;
      t.stub.tear = { mode: 'short', times: 1 };
      let Y;
      t.stub.after['files.update'] = (p, n) => { if (n === 1) Y = t.stub.foreignWrite(F, '{"theirs":1}'); };
      await assert.rejects(() => t.a.write('/doc.json', '{"a":1234567}', guarded ? { ifRevision: rev } : {}), (e) => {
        if (guarded) {
          assert.equal(e.code, 'REVISION_CONFLICT');
          assert.equal(e.details.stage, 'verify');
          assert.equal(e.details.reason, 'torn_then_superseded');
          assert.equal(e.details.our_write_current, null);
        } else {
          assert.equal(e.code, 'AIFS_WRITE_VERIFY_FAILED');
          assert.equal(e.details.reason, 'superseded_before_retry');
          assert.equal(e.details.current_revision, Y);
        }
        return true;
      });
      assert.equal(t.stub.count('files.update'), 1);
      assert.equal(t.stub.headText(F), '{"theirs":1}');
    } finally { await t.done(); }
  });

  test(`GW-19 end marker lost, head moved before the marker check, our revision torn (${guarded ? 'guarded' : 'unguarded'}): no rewrite`, async () => {
    const t = await setup();
    try {
      const F = t.stub.addFile('doc.md', 'root', `v1${MARK}`);
      const rev = t.stub.head(F).id;
      t.stub.tear = { mode: 'corrupt', times: 1 };
      let sizeChecks = 0;
      t.stub.after['files.get'] = (p) => { if (p.fields === 'headRevisionId, size, md5Checksum' && ++sizeChecks === 1) t.stub.foreignWrite(F, `theirs${MARK}`); };
      await assert.rejects(() => t.a.write('/doc.md', `ours${MARK}`, guarded ? { ifRevision: rev } : {}), (e) => {
        assert.equal(e.code, guarded ? 'REVISION_CONFLICT' : 'AIFS_WRITE_VERIFY_FAILED');
        assert.equal(e.details.reason, guarded ? 'torn_then_superseded' : 'superseded_before_retry');
        return true;
      });
      assert.equal(t.stub.count('files.update'), 1);
    } finally { await t.done(); }
  });

  test(`GW-18b a follower lands between our upload and the size check; ours is complete (${guarded ? 'guarded' : 'unguarded'}): success with superseded_by; no rewrite`, async () => {
    const t = await setup();
    try {
      const F = t.stub.addFile('doc.json', 'root', '{}');
      const rev = t.stub.head(F).id;
      let Y;
      t.stub.after['files.update'] = (p, n) => { if (n === 1) Y = t.stub.foreignWrite(F, '{"theirs":1}'); };
      const res = await t.a.write('/doc.json', '{"a":1}', guarded ? { ifRevision: rev } : {});
      assert.equal(res.superseded_by, Y);
      assert.notEqual(res.revision, Y);
      assert.ok(t.stub.file(F).revisions.some((r) => r.id === res.revision));
      assert.equal(t.stub.count('files.update'), 1);
    } finally { await t.done(); }
  });

  test(`GW-19b the head moves between the size check and the marker check; ours is complete (${guarded ? 'guarded' : 'unguarded'}): success with superseded_by`, async () => {
    const t = await setup();
    try {
      const F = t.stub.addFile('doc.md', 'root', `v1${MARK}`);
      const rev = t.stub.head(F).id;
      let Y; let sizeChecks = 0;
      t.stub.after['files.get'] = (p) => { if (p.fields === 'headRevisionId, size, md5Checksum' && ++sizeChecks === 1) Y = t.stub.foreignWrite(F, `restored by someone${MARK}`); };
      const res = await t.a.write('/doc.md', `ours${MARK}`, guarded ? { ifRevision: rev } : {});
      assert.equal(res.superseded_by, Y);
      assert.equal(t.stub.count('files.update'), 1);
    } finally { await t.done(); }
  });

  test(`GW-18c head moved and our revision can't be read after the retries (${guarded ? 'guarded' : 'unguarded'}): unverifiable`, async () => {
    const t = await setup();
    try {
      const F = t.stub.addFile('doc.json', 'root', '{}');
      const rev = t.stub.head(F).id;
      t.stub.after['files.update'] = (p, n) => { if (n === 1) t.stub.foreignWrite(F, '{"theirs":1}'); };
      t.stub.hooks['revisions.get'] = (p) => { if (p.alt !== 'media') throw driveError(500, 'backendError'); };
      await assert.rejects(() => t.a.write('/doc.json', '{"a":1}', guarded ? { ifRevision: rev } : {}), (e) => {
        assert.equal(e.code, guarded ? 'REVISION_CONFLICT' : 'AIFS_WRITE_VERIFY_FAILED');
        assert.equal(e.details.reason, 'unverifiable');
        if (guarded) { assert.equal(e.details.stage, 'verify'); assert.equal(e.details.our_write_current, null); }
        return true;
      });
      assert.equal(t.stub.count('files.update'), 1);
    } finally { await t.done(); }
  });
}

// ─── §3.6 0-byte overwrite ───────────────────────────────────────────

test('GW-20 overwrite with "": files.update gets a readable stream of 0 bytes; success', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('doc.md', 'root', 'old bytes');
    const res = await t.a.write('/doc.md', '');
    const upd = t.stub.calls.find((c) => c.op === 'files.update');
    assert.ok(upd.params.media.body instanceof Readable);
    assert.equal(t.stub.headText(F), '');
    assert.equal(res.revision, t.stub.head(F).id);
  } finally { await t.done(); }
});

async function captureClient() {
  // The real @googleapis/drive client with a stub transport (no network): every request is
  // captured and answered by a tiny router.
  const captured = [];
  const auth = {
    request: async (opts) => {
      let body = null;
      if (opts.data && typeof opts.data.pipe === 'function') {
        const chunks = [];
        for await (const c of opts.data) chunks.push(Buffer.from(c));
        body = Buffer.concat(chunks);
      }
      captured.push({ method: opts.method, url: opts.url, params: opts.params, data: opts.data, body });
      const u = String(opts.url);
      if (u.includes('/files') && opts.method === 'GET' && !/\/files\/[^/?]+/.test(u)) {
        return { data: { files: /name = 'doc\.md'/.test(opts.params?.q || '') ? [{ id: 'F1', name: 'doc.md', mimeType: 'text/plain' }] : [] }, status: 200, headers: {} };
      }
      if (opts.method === 'GET') return { data: { headRevisionId: 'r2', size: '0', md5Checksum: 'd41d8cd98f00b204e9800998ecf8427e' }, status: 200, headers: {} };
      return { data: { id: u.includes('/files/F1') ? 'F1' : 'F2', headRevisionId: 'r2', size: '0', mimeType: 'text/plain' }, status: 200, headers: {} };
    },
  };
  return { captured, drive: driveApi({ version: 'v3', auth }) };
}

test('GW-21 real request building: an update with content "" is a media upload (uploadType=media) with a 0-byte stream, not a metadata-only PATCH', async () => {
  const t = await setup();
  try {
    const c = await captureClient();
    t.a.drive = c.drive;
    await t.a.write('/doc.md', '');
    const upd = c.captured.find((x) => x.method === 'PATCH');
    assert.match(upd.url, /\/upload\/drive\/v3\/files\/F1/);
    assert.equal(upd.params.uploadType, 'media');
    assert.ok(upd.data, 'a body is sent');
    assert.equal(upd.body.length, 0);
  } finally { await t.done(); }
});

test('GW-21b real request building: a create with content "" is multipart with an empty media part', async () => {
  const t = await setup();
  try {
    const c = await captureClient();
    t.a.drive = c.drive;
    await t.a.write('/new.md', '');
    const post = c.captured.find((x) => x.method === 'POST');
    assert.match(post.url, /\/upload\/drive\/v3\/files/);
    assert.equal(post.params.uploadType, 'multipart');
    const text = post.body.toString('utf-8');
    assert.match(text, /"name":"new\.md"/);
    // The media part: its headers, a blank line, then straight to the closing boundary.
    assert.match(text, /content-type: text\/plain\r\n\r\n\r\n--[^\r\n]+--/i);
  } finally { await t.done(); }
});

// ─── §3.7 refused creates ───────────────────────────────────────────

test('GW-22 a refused folder create is ACCESS_DENIED naming the folder, action create', async () => {
  const t = await setup();
  try {
    t.stub.addFolder('locked');
    t.stub.hooks['files.create'] = () => { throw driveError(403, 'insufficientFilePermissions'); };
    await assert.rejects(() => t.a.write('/locked/sub/new.md', 'x'), (e) => {
      assert.equal(e.code, 'ACCESS_DENIED');
      assert.equal(e.message, "You don't have permission to create files in /locked.");
      assert.equal(e.details.folder, '/locked');
      assert.equal(e.details.action, 'create');
      return true;
    });
  } finally { await t.done(); }
});

test('GW-23 a refused file create is ACCESS_DENIED naming the parent folder', async () => {
  const t = await setup();
  try {
    t.stub.addFolder('shared');
    t.stub.hooks['files.create'] = () => { throw driveError(403); };
    await assert.rejects(() => t.a.write('/shared/new.md', 'x'), (e) => {
      assert.equal(e.code, 'ACCESS_DENIED');
      assert.equal(e.message, "You don't have permission to create files in /shared.");
      assert.deepEqual(e.details, { path: '/shared/new.md', folder: '/shared', action: 'create' });
      return true;
    });
  } finally { await t.done(); }
});

test('GW-22b file create 403 reasons: rate limit retried then BACKEND_ERROR; quota BACKEND_ERROR; permission reasons ACCESS_DENIED', async () => {
  for (const [reason, code, creates] of [
    ['rateLimitExceeded', 'BACKEND_ERROR', 2],
    ['storageQuotaExceeded', 'BACKEND_ERROR', 1],
    ['insufficientFilePermissions', 'ACCESS_DENIED', 1],
    [undefined, 'ACCESS_DENIED', 1],
  ]) {
    const t = await setup();
    try {
      t.stub.hooks['files.create'] = () => { throw driveError(403, reason); };
      await assert.rejects(() => t.a.write('/new.md', 'x'), (e) => {
        assert.equal(e.code, code, String(reason));
        if (code === 'BACKEND_ERROR') { assert.equal(e.details.reason, reason); assert.match(e.message, new RegExp(reason)); }
        else assert.match(e.message, /permission to create files in \//);
        return true;
      });
      assert.equal(t.stub.count('files.create'), creates, String(reason));
    } finally { await t.done(); }
  }
});

test('GW-24 writeBatch with a refused parent: ACCESS_DENIED for the whole batch, nothing written', async () => {
  const t = await setup();
  try {
    t.stub.addFolder('locked');
    t.stub.hooks['files.create'] = (p) => { if (p.requestBody?.mimeType === FOLDER) throw driveError(403, 'insufficientFilePermissions'); };
    await assert.rejects(() => t.a.writeBatch([{ path: '/ok.md', content: 'a' }, { path: '/locked/new/x.md', content: 'b' }]), (e) => e.code === 'ACCESS_DENIED' && e.details.action === 'create');
    assert.equal(t.stub.count('files.update'), 0);
    assert.equal(t.stub.named('ok.md').length, 0);
  } finally { await t.done(); }
});

test('GW-35 writeBatch failure entries carry the error details (DUPLICATE_FILE, refused create, REVISION_CONFLICT restored false)', async () => {
  const t = await setup();
  try {
    t.stub.addFolder('d');
    const G = t.stub.addFile('guarded.md', 'root', `v1${MARK}`);
    const rev = t.stub.head(G).id;
    t.stub.after['files.create'] = (p) => {
      if (p.requestBody?.name === 'dup.md') t.stub.addFile('dup.md', 'root', 'theirs', { createdTime: '2020-01-01T00:00:00.000Z' });
    };
    const base = t.stub.hooks;
    base['files.create'] = (p) => { if (p.requestBody?.name === 'denied.md') throw driveError(403, 'insufficientFilePermissions'); };
    base['files.update'] = (p) => { if (p.fileId === G && !base._fired) { base._fired = true; t.stub.foreignWrite(G, 'no marker'); } };
    const r = await t.a.writeBatch([
      { path: '/dup.md', content: 'ours' },
      { path: '/d/denied.md', content: 'x' },
      { path: '/guarded.md', content: `ours${MARK}`, options: { ifRevision: rev } },
    ]);
    assert.equal(r.failed, 3);
    const [dup, denied, conflict] = r.results.map((x) => x.error);
    assert.equal(dup.code, 'DUPLICATE_FILE'); assert.ok(dup.ours); assert.equal(dup.others.length, 1);
    assert.equal(denied.code, 'ACCESS_DENIED'); assert.equal(denied.folder, '/d'); assert.equal(denied.action, 'create');
    assert.equal(conflict.code, 'REVISION_CONFLICT'); assert.equal(conflict.restored, false); assert.equal(conflict.our_write_current, true);
  } finally { await t.done(); }
});

test('writeBatch success entries carry superseded_by, guard_check and duplicates', async () => {
  const t = await setup();
  try {
    const F = t.stub.addFile('a.json', 'root', '{}');
    t.stub.after['files.update'] = (p, n) => { if (p.fileId === F && n === 1) t.stub.foreignWrite(F, '{"theirs":1}'); };
    const r = await t.a.writeBatch([{ path: '/a.json', content: '{"a":1}' }]);
    assert.equal(r.succeeded, 1);
    assert.ok(r.results[0].superseded_by);
  } finally { await t.done(); }
});

// ─── §3.9 verbose ────────────────────────────────────────────────────

test('GW-34 the verbose trace of a write shows the slow paths and holds no token, no Authorization value and no file bytes', async () => {
  const t = await setup();
  try {
    t.stub.addFolder('d');
    const F = t.stub.addFile('doc.md', 'root', 'v1');
    const rev = t.stub.head(F).id;
    let out = '';
    const trace = createTrace({ enabled: true, write: (s) => { out += s; } });
    t.a.setTrace(trace);
    await t.a.write('/d/sub/new.md', 'SECRET-CONTENT-BYTES');
    await t.a.write('/doc.md', 'SECRET-CONTENT-BYTES-2', { ifRevision: rev });
    trace.summary('aifs_write');
    assert.match(out, /resolve \/d: files\.list in root \(\d+ ms\)/);
    assert.match(out, /ensure \/d\/sub: created folder D\d+ \(\d+ ms\)/);
    assert.match(out, /write \/doc\.md: guard check ok \(\d+ ms\)/);
    assert.match(out, /aifs_write done: \d+ backend call\(s\)/);
    assert.doesNotMatch(out, /SECRET-TOKEN-VALUE/);
    assert.doesNotMatch(out, /Authorization|Bearer/i);
    assert.doesNotMatch(out, /SECRET-CONTENT/);
  } finally { await t.done(); }
});

// ─── through the executor (stub Drive loaded with --import) ─────────

async function execInstall() {
  const { mkdir } = await import('node:fs/promises');
  const { spawnSync } = await import('node:child_process');
  const root = await mkdtemp(path.join(os.tmpdir(), 'gd-exec-write-'));
  const creds = path.join(root, '.agent-index', 'credentials');
  await mkdir(creds, { recursive: true });
  await writeFile(path.join(root, 'agent-index.json'), JSON.stringify({
    remote_filesystem: {
      backend: 'gdrive',
      connection: { client_id: 'C.apps.googleusercontent.com', client_secret: 'S' },
      auth: { method: 'per-member', credential_store: '.agent-index/credentials/' },
    },
  }));
  const stateFile = path.join(root, 'drive.json');
  const stub = createDriveStub({ stateFile });
  await writeFile(stateFile, JSON.stringify({ seq: 0, clock: Date.parse('2026-01-01T00:00:00Z'), files: {} }));
  const EXEC = path.join(here, '..', 'exec.mjs');
  const PRELOAD = pathToFileURL(path.join(here, '..', 'test-fixtures', 'exec-preload.mjs')).href;
  const run = (tool, args, env = {}) => {
    const r = spawnSync(process.execPath, ['--no-warnings', '--import', PRELOAD, EXEC, tool, JSON.stringify(args)], {
      encoding: 'utf8',
      env: { ...process.env, AIFS_CONFIG_PATH: path.join(root, 'agent-index.json'), AIFS_TEST_DRIVE_STATE: stateFile, AIFS_VERBOSE: '', AIFS_SANDBOXED: '1', ...env },
    });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { out = { raw: r.stdout }; }
    return { code: r.status, out, stderr: r.stderr };
  };
  return { root, creds, stub, run, done: () => rm(root, { recursive: true, force: true }) };
}

test('GW-18b through the executor: aifs_write returns superseded_by', async () => {
  const t = await execInstall();
  try {
    const F = t.stub.addFile('doc.json', 'root', '{}');
    const r = t.run('aifs_write', { path: '/doc.json', content: '{"a":1}' }, { AIFS_TEST_SCENARIO: 'superseded' });
    assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
    assert.equal(r.out.success, true);
    assert.equal(r.out.superseded_by, t.stub.head(F).id);
    assert.notEqual(r.out.revision, r.out.superseded_by);
  } finally { await t.done(); }
});

test('executor, AIFS_VERBOSE=1: resolution steps with timings and a summary on stderr; no token or content', async () => {
  const t = await execInstall();
  try {
    const D = t.stub.addFolder('shared');
    t.stub.addFile('doc.md', D, 'v1');
    const r = t.run('aifs_write', { path: '/shared/doc.md', content: 'SECRET-CONTENT-BYTES' }, { AIFS_VERBOSE: '1' });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /resolve \/shared: files\.list in root \(\d+ ms\)/);
    assert.match(r.stderr, /aifs_write done: \d+ backend call\(s\)/);
    assert.doesNotMatch(r.stderr, /SECRET-TOKEN-VALUE|SECRET-CONTENT|Bearer/);
    // A second call resolves from the saved path cache.
    const r2 = t.run('aifs_write', { path: '/shared/doc.md', content: 'again' }, { AIFS_VERBOSE: '1' });
    assert.match(r2.stderr, /resolve \/shared\/doc\.md: cache hit -> F\d+/);
  } finally { await t.done(); }
});

test('executor: a refused permission listing is visible false / backend_refused with exit 0', async () => {
  const t = await execInstall();
  try {
    t.stub.addFile('doc.md', 'root', 'v1');
    const r = t.run('aifs_get_permissions', { path: '/doc.md' }, { AIFS_TEST_SCENARIO: 'perms403' });
    assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
    assert.equal(r.out.visible, false);
    assert.equal(r.out.reason, 'backend_refused');
    assert.equal(r.out.listing_version, 2);
  } finally { await t.done(); }
});
