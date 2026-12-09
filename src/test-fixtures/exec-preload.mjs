// Loaded with `node --import` by executor tests (core 4.3.0 part E §3.13): the executor runs
// unchanged, but every GoogleDriveAdapter talks to the file-backed stub Drive named by
// AIFS_TEST_DRIVE_STATE instead of Google, signed in with a fixed test token. Test-only.
//
// AIFS_TEST_SCENARIO:
//   superseded  another save lands right after this call's first upload
//   perms403    permissions.list is refused (403)
import { GoogleDriveAdapter } from '../adapters/gdrive.js';
import { createDriveStub, driveError } from './drive-stub.mjs';

const realInitialize = GoogleDriveAdapter.prototype.initialize;
GoogleDriveAdapter.prototype.initialize = async function initialize(connection, credentialStore) {
  await realInitialize.call(this, connection, credentialStore);
  const stub = createDriveStub({ stateFile: process.env.AIFS_TEST_DRIVE_STATE });
  const scenario = process.env.AIFS_TEST_SCENARIO || '';
  if (scenario === 'superseded') {
    stub.after['files.update'] = (p, n) => { if (n === 1) stub.foreignWrite(p.fileId, '{"theirs":1}'); };
  }
  if (scenario === 'perms403') {
    stub.hooks['permissions.list'] = () => { throw driveError(403, 'insufficientFilePermissions'); };
  }
  this.drive = stub.drive;
  this.tokens = { access_token: 'SECRET-TOKEN-VALUE', expiry_date: Date.now() + 3_600_000 };
  this._sleep = async () => {};
};
