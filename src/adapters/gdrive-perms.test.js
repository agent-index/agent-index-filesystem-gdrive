// gdrive 2.13.0 permission listing version 2 (core 4.3.0 technical design part E §3.8, §6;
// C2 #17, O22, R1, E5, E6) and GW-39 (403 reasons on the listing path).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveAdapter } from './gdrive.js';
import { driveError } from '../test-fixtures/drive-stub.mjs';

const FOLDER = 'application/vnd.google-apps.folder';

/**
 * An adapter whose Drive answers files.get with `item` and permissions.list with `perms`
 * (or the given functions). connection.drive_id makes it a Shared Drive org.
 */
function permsAdapter({ item = {}, perms = [], connection = {}, filesGet, permsList, resolve } = {}) {
  const a = new GoogleDriveAdapter();
  a.connection = connection;
  a.tokens = { access_token: 't' };
  a._sleep = async () => {};
  a._resolvePathToId = resolve || (async () => 'ITEM');
  const calls = { permsList: 0, deleted: [] };
  a.drive = {
    files: {
      get: filesGet || (async () => ({ data: { id: 'ITEM', mimeType: 'text/plain', parents: ['PARENT'], capabilities: { canEdit: true }, ...item } })),
    },
    permissions: {
      list: async (params) => {
        calls.permsList++;
        if (permsList) return permsList(params, calls.permsList);
        return { data: { permissions: perms } };
      },
      delete: async (params) => { calls.deleted.push(params.permissionId); return { data: {} }; },
    },
  };
  return { a, calls };
}

const sd = (role, permissionType, inheritedFrom, inherited = true) => ({ permissionType, role, inherited, ...(inheritedFrom ? { inheritedFrom } : {}) });

test('GP-1 editor on a Shared Drive: visible; organizer / fileOrganizer / writer are Manager / Content manager / Contributor, all role writer', async () => {
  const { a } = permsAdapter({
    connection: { drive_id: 'DRV' },
    item: { driveId: 'DRV' },
    perms: [
      { id: 'p1', emailAddress: 'mgr@x.com', type: 'user', role: 'organizer', permissionDetails: [sd('organizer', 'member', 'DRV')] },
      { id: 'p2', emailAddress: 'cm@x.com', type: 'user', role: 'fileOrganizer', permissionDetails: [sd('fileOrganizer', 'member', 'DRV')] },
      { id: 'p3', emailAddress: 'w@x.com', type: 'user', role: 'writer', permissionDetails: [sd('writer', 'file', null, false)] },
    ],
  });
  const r = await a.getPermissions('/shared/x');
  assert.equal(r.listing_version, 2);
  assert.equal(r.visible, true);
  assert.equal(r.caller_can_edit, true);
  assert.equal(r.item_id, 'ITEM');
  assert.equal(r.drive_id, 'DRV');
  assert.deepEqual(r.permissions.map((p) => [p.subject, p.role, p.backend_role, p.backend_role_name]), [
    ['mgr@x.com', 'writer', 'organizer', 'Manager'],
    ['cm@x.com', 'writer', 'fileOrganizer', 'Content manager'],
    ['w@x.com', 'writer', 'writer', 'Contributor'],
  ]);
  assert.equal(r.permissions[2].inherited, false);
  assert.equal(r.permissions[2].inherited_from, null);
  assert.equal(r.permissions[2].inherited_from_id, null);
  assert.equal(r.permissions[2].inherited_via, null);
  assert.equal(r.permissions[0].subject_type, 'user');
});

test('GP-2 a reader (canEdit false): visible false, not_editor, permissions [], partial_permissions kept, the plain message', async () => {
  const { a } = permsAdapter({
    item: { capabilities: { canEdit: false } },
    perms: [{ id: 'p1', emailAddress: 'me@x.com', type: 'user', role: 'reader' }],
  });
  const r = await a.getPermissions('/shared/x');
  assert.equal(r.visible, false);
  assert.equal(r.reason, 'not_editor');
  assert.deepEqual(r.permissions, []);
  assert.equal(r.partial_permissions.length, 1);
  assert.equal(r.caller_can_edit, false);
  assert.match(r.message, /That doesn't mean nobody has access/);
});

test('GP-3 a folder: canAddChildren counts as editing', async () => {
  const { a } = permsAdapter({
    item: { mimeType: FOLDER, capabilities: { canEdit: false, canAddChildren: true } },
    perms: [{ id: 'p1', emailAddress: 'o@x.com', type: 'user', role: 'owner' }],
  });
  const r = await a.getPermissions('/shared/folder');
  assert.equal(r.visible, true);
});

test('GP-4 a 403 from permissions.list: visible false, backend_refused', async () => {
  const { a } = permsAdapter({ permsList: () => { throw driveError(403, 'insufficientFilePermissions'); } });
  const r = await a.getPermissions('/shared/x');
  assert.equal(r.visible, false);
  assert.equal(r.reason, 'backend_refused');
  assert.deepEqual(r.permissions, []);
});

test('GP-5 an editor whose listing has only reader entries, or only an anyone / domain writer: incomplete_listing', async () => {
  for (const perms of [
    [{ id: 'p1', emailAddress: 'r@x.com', type: 'user', role: 'reader' }],
    [{ id: 'p2', type: 'anyone', role: 'writer' }, { id: 'p3', type: 'domain', domain: 'x.com', role: 'writer' }],
  ]) {
    const { a } = permsAdapter({ perms });
    const r = await a.getPermissions('/shared/x');
    assert.equal(r.visible, false);
    assert.equal(r.reason, 'incomplete_listing');
    assert.equal(r.partial_permissions.length, perms.length);
  }
});

test('GP-6 include_inherited false on a Shared Drive item whose editors are all inherited: still visible; inherited entries removed', async () => {
  const { a } = permsAdapter({
    connection: { drive_id: 'DRV' },
    item: { driveId: 'DRV' },
    perms: [
      { id: 'p1', emailAddress: 'mgr@x.com', type: 'user', role: 'organizer', permissionDetails: [sd('organizer', 'member', 'DRV')] },
      { id: 'p2', emailAddress: 'r@x.com', type: 'user', role: 'reader', permissionDetails: [sd('reader', 'file', null, false)] },
    ],
  });
  const r = await a.getPermissions('/shared/x', { includeInherited: false });
  assert.equal(r.visible, true);
  assert.deepEqual(r.permissions.map((p) => p.subject), ['r@x.com']);
});

test('GP-6b hidden listing with include_inherited false: partial_permissions is the unfiltered entries (same as OneDrive)', async () => {
  for (const canEdit of [false, true]) {
    const { a } = permsAdapter({
      connection: { drive_id: 'DRV' },
      item: { driveId: 'DRV', capabilities: { canEdit } },
      perms: [
        { id: 'p1', emailAddress: 'inh@x.com', type: 'user', role: 'reader', permissionDetails: [sd('reader', 'member', 'DRV')] },
        { id: 'p2', emailAddress: 'r@x.com', type: 'user', role: 'reader', permissionDetails: [sd('reader', 'file', null, false)] },
      ],
    });
    const r = await a.getPermissions('/shared/x', { includeInherited: false });
    assert.equal(r.visible, false);
    assert.equal(r.reason, canEdit ? 'incomplete_listing' : 'not_editor');
    assert.deepEqual(r.permissions, []);
    assert.deepEqual(r.partial_permissions.map((p) => p.permission_id), ['p1', 'p2']);
  }
});

test('GP-7 My Drive (no permissionDetails): inherited null; Owner / Editor names; parent from parents[0], drive_id null (GP-9)', async () => {
  const { a } = permsAdapter({
    item: { parents: ['MYPARENT'] },
    perms: [
      { id: 'p1', emailAddress: 'o@x.com', type: 'user', role: 'owner' },
      { id: 'p2', emailAddress: 'e@x.com', type: 'user', role: 'writer' },
    ],
  });
  const r = await a.getPermissions('/me/x');
  assert.equal(r.visible, true);
  assert.deepEqual(r.permissions.map((p) => [p.role, p.backend_role_name, p.inherited]), [['owner', 'Owner', null], ['writer', 'Editor', null]]);
  assert.deepEqual(r.parent, { id: 'MYPARENT', drive_id: null });
  assert.equal(r.drive_id, null);
});

test('GP-8 a Shared Drive member source: inherited_via shared_drive, inherited_from "/", inherited_from_id the drive; a folder source: the folder id', async () => {
  const { a } = permsAdapter({
    connection: { drive_id: 'DRV' },
    item: { driveId: 'DRV', parents: ['SHR'] },
    perms: [
      { id: 'p1', emailAddress: 'mgr@x.com', type: 'user', role: 'organizer', permissionDetails: [sd('organizer', 'member', 'DRV')] },
      { id: 'p2', emailAddress: 'm2@x.com', type: 'user', role: 'writer', permissionDetails: [sd('writer', 'member', null)] },
      { id: 'p3', emailAddress: 'all@x.com', type: 'group', role: 'reader', permissionDetails: [sd('reader', 'file', 'SHR')] },
    ],
  });
  a.pathCache.set('/shared', { id: 'SHR', mimeType: FOLDER });
  const r = await a.getPermissions('/shared/x');
  const [m, m2, f] = r.permissions;
  assert.equal(m.inherited, true); assert.equal(m.inherited_via, 'shared_drive'); assert.equal(m.inherited_from, '/'); assert.equal(m.inherited_from_id, 'DRV');
  assert.equal(m2.inherited_from, 'gdrive-id:unknown'); assert.equal(m2.inherited_from_id, 'DRV'); assert.equal(m2.inherited_via, 'shared_drive');
  assert.equal(f.inherited_via, 'folder'); assert.equal(f.inherited_from, '/shared'); assert.equal(f.inherited_from_id, 'SHR');
  assert.equal(f.subject_type, 'group');
  assert.deepEqual(r.parent, { id: 'SHR', drive_id: 'DRV' });
});

test('GP-10 the double listing stays: an inherited reader and a direct writer on one principal are two entries', async () => {
  const { a } = permsAdapter({
    connection: { drive_id: 'DRV' },
    item: { driveId: 'DRV' },
    perms: [{ id: 'p1', emailAddress: 'sam@x.com', type: 'user', role: 'writer', permissionDetails: [sd('reader', 'file', 'SHR'), sd('writer', 'file', null, false)] }],
  });
  const r = await a.getPermissions('/shared/x');
  assert.equal(r.visible, true);
  assert.deepEqual(r.permissions.map((p) => [p.subject, p.role, p.inherited]), [['sam@x.com', 'reader', true], ['sam@x.com', 'writer', false]]);
});

test('GP-11 a domain grant is listed as domain:{domain}, and unshare("domain:{domain}") deletes it', async () => {
  const perms = [
    { id: 'o1', emailAddress: 'o@x.com', type: 'user', role: 'owner' },
    { id: 'dom1', type: 'domain', domain: 'example.com', role: 'reader' },
  ];
  const { a, calls } = permsAdapter({ perms });
  const r = await a.getPermissions('/me/x');
  const d = r.permissions.find((p) => p.subject_type === 'domain');
  assert.equal(d.subject, 'domain:example.com');
  const u = await a.unshare('/me/x', 'domain:example.com');
  assert.equal(u.unshared, true);
  assert.deepEqual(calls.deleted, ['dom1']);
});

test('GW-39 403 reasons: a rate-limited lookup is BACKEND_ERROR with its reason; a refused lookup ACCESS_DENIED; a rate-limited listing is retried, then BACKEND_ERROR (never visible false)', async () => {
  const rate = permsAdapter({ resolve: async () => { throw driveError(403, 'rateLimitExceeded'); } }).a;
  await assert.rejects(() => rate.getPermissions('/shared/x'), (e) => e.code === 'BACKEND_ERROR' && e.details.reason === 'rateLimitExceeded');
  const denied = permsAdapter({ resolve: async () => { throw driveError(403, 'insufficientFilePermissions'); } }).a;
  await assert.rejects(() => denied.getPermissions('/shared/x'), (e) => e.code === 'ACCESS_DENIED' && /read permissions of/.test(e.message));
  const { a, calls } = permsAdapter({ permsList: () => { throw driveError(403, 'userRateLimitExceeded'); } });
  await assert.rejects(() => a.getPermissions('/shared/x'), (e) => e.code === 'BACKEND_ERROR' && e.details.reason === 'userRateLimitExceeded');
  assert.equal(calls.permsList, 2);
  const quota = permsAdapter({ permsList: () => { throw driveError(403, 'dailyLimitExceeded'); } }).a;
  await assert.rejects(() => quota.getPermissions('/shared/x'), (e) => e.code === 'BACKEND_ERROR');
});

test('GP-12 a missing path is PATH_NOT_FOUND', async () => {
  const { a } = permsAdapter({ resolve: async () => null });
  await assert.rejects(() => a.getPermissions('/nope'), (e) => e.code === 'PATH_NOT_FOUND');
});

test('share inherit:false (review round 1, finding 2): a rate-limit or quota 403 is BACKEND_ERROR with its reason; a plain 403 is still ACCESS_DENIED; no grant either way', async () => {
  for (const [reason, code] of [['sharingRateLimitExceeded', 'BACKEND_ERROR'], ['dailyLimitExceeded', 'BACKEND_ERROR'], [null, 'ACCESS_DENIED']]) {
    const { a } = permsAdapter({ connection: { drive_id: 'DRV' } });
    a._withAutoRefresh = (fn) => fn();
    let created = 0;
    a.drive.files.update = async () => { throw driveError(403, reason || undefined, 'refused'); };
    a.drive.permissions.create = async () => { created++; return { data: { id: 'P' } }; };
    await assert.rejects(() => a.share('/shared/x', 'sam@x.com', 'reader', { inherit: false }),
      (e) => e.code === code && (reason ? e.details?.reason === reason : true));
    assert.equal(created, 0, `${reason || 'permission'}: the grant must not be added`);
  }
});
