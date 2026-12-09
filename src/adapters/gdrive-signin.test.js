// Sign-in hooks for the shared library (gdrive 2.13.0; core 4.3.0 technical design part A
// §3.3, §3.8): PKCE and state, the code exchange under the credential lock, and the removal of
// the in-process callback server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as gdriveModule from './gdrive.js';
import { GoogleDriveAdapter, PROC_NONCE } from './gdrive.js';

async function initAdapter() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gd-signin-'));
  const a = new GoogleDriveAdapter();
  await a.initialize({ client_id: 'cid', client_secret: 'csecret', root_folder_id: 'r' }, dir);
  return { a, dir };
}

test('signInProvider names Google Drive', () => {
  const a = new GoogleDriveAdapter();
  assert.deepEqual(a.signInProvider, { backend: 'gdrive', service: 'Google Drive', account: 'Google' });
});

test('createSignIn: the link carries state, an S256 code_challenge of the returned verifier, and the unchanged redirect', async () => {
  const { a, dir } = await initAdapter();
  try {
    const state = 'S'.repeat(43);
    const r = await a.createSignIn({ fresh: true, state });
    assert.equal(r.state, state);
    assert.equal(typeof r.code_verifier, 'string');
    const u = new URL(r.auth_url);
    assert.equal(u.searchParams.get('state'), state);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    const challenge = u.searchParams.get('code_challenge');
    assert.equal(challenge.length, 43);
    const expected = createHash('sha256').update(r.code_verifier).digest('base64url');
    assert.equal(challenge, expected);
    assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:3939/callback');
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.equal(u.searchParams.get('prompt'), 'consent');
    // A second link has a different verifier.
    const r2 = await a.createSignIn({ fresh: true, state });
    assert.notEqual(r2.code_verifier, r.code_verifier);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('signInSecrets: from the record; null without a verifier or state', () => {
  const a = new GoogleDriveAdapter();
  assert.deepEqual(a.signInSecrets({ state: 's', code_verifier: 'v' }), { state: 's', code_verifier: 'v' });
  assert.equal(a.signInSecrets({ state: 's' }), null);
  assert.equal(a.signInSecrets({ code_verifier: 'v' }), null);
  assert.equal(a.signInSecrets(null), null);
});

test('exchangeCode: passes the verifier to getToken and replaces the store, waiting for a held credential lock', async () => {
  const { a, dir } = await initAdapter();
  try {
    await writeFile(path.join(dir, 'gdrive.json'), JSON.stringify({ access_token: 'old', refresh_token: 'old-r' }));
    const seen = [];
    a.oauth2Client.getToken = async (opts) => { seen.push(opts); return { tokens: { access_token: 'new', refresh_token: 'new-r', expiry_date: Date.now() + 3600e3 } }; };
    a._getUserEmail = async () => 'me@example.com';
    // Another holder has the credential lock (live and fresh).
    const lockFile = a._lockFilePath('/.agent-index-credentials');
    await mkdir(path.dirname(lockFile), { recursive: true });
    await writeFile(lockFile, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now() }));
    const t0 = Date.now();
    setTimeout(() => {
      writeFile(lockFile, JSON.stringify({ pid: process.pid, nonce: PROC_NONCE, ts: Date.now(), released: true })).catch(() => {});
    }, 300);
    const res = await a.withCredentialLock(() => a.exchangeCode({ code: '4/abc', code_verifier: 'VERIFIER' }));
    assert.ok(Date.now() - t0 >= 250, 'the exchange waited for the lock');
    assert.deepEqual(res, { user_identity: 'me@example.com' });
    assert.deepEqual(seen, [{ code: '4/abc', codeVerifier: 'VERIFIER' }]);
    const disk = JSON.parse(await readFile(path.join(dir, 'gdrive.json'), 'utf-8'));
    assert.equal(disk.access_token, 'new');
    assert.equal(disk.refresh_token, 'new-r', 'a fresh sign-in replaces the store as is');
    assert.equal(a.tokens.access_token, 'new');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('exchangeCode (review round 1, finding 1): the tokens event from getToken does not write the store; it ends as exactly the new tokens', async () => {
  const { a, dir } = await initAdapter();
  try {
    await writeFile(path.join(dir, 'gdrive.json'), JSON.stringify({ access_token: 'old', refresh_token: 'old-r', stale_key: 'x' }));
    const fresh = { access_token: 'new', refresh_token: 'new-r', expiry_date: Date.now() + 3600e3 };
    let writes = 0;
    const realWrite = a._writeCredential.bind(a);
    a._writeCredential = async (t) => { writes++; return realWrite(t); };
    // Like google-auth-library: getToken emits 'tokens' before it resolves.
    a.oauth2Client.getToken = async () => { a.oauth2Client.emit('tokens', { ...fresh }); return { tokens: { ...fresh } }; };
    a._getUserEmail = async () => 'me@example.com';
    await a.withCredentialLock(() => a.exchangeCode({ code: '4/abc', code_verifier: 'V' }));
    await new Promise((r) => setTimeout(r, 50)); // let any stray listener write land
    assert.equal(writes, 0, 'the tokens listener must not write during the exchange');
    const disk = JSON.parse(await readFile(path.join(dir, 'gdrive.json'), 'utf-8'));
    assert.deepEqual(disk, fresh);
    assert.equal(a._exchanging, false);
    // After the exchange the listener writes again (a later silent refresh is kept).
    a.oauth2Client.emit('tokens', { access_token: 'later', expiry_date: Date.now() + 7200e3 });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(writes, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('exchangeCode (finding 1): a failed getToken clears the exchanging flag', async () => {
  const { a, dir } = await initAdapter();
  try {
    a.oauth2Client.getToken = async () => { throw new Error('boom'); };
    await assert.rejects(() => a.exchangeCode({ code: 'x', code_verifier: 'v' }), (e) => e.code === 'AUTH_FAILED');
    assert.equal(a._exchanging, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('exchangeCode: invalid_grant is a retryable AUTH_FAILED; redirect_uri_mismatch is not retryable', async () => {
  const a = new GoogleDriveAdapter();
  a.oauth2Client = { getToken: async () => { const e = new Error('invalid_grant'); e.response = { data: { error: 'invalid_grant' } }; throw e; } };
  await assert.rejects(() => a.exchangeCode({ code: 'x', code_verifier: 'v' }),
    (e) => e.code === 'AUTH_FAILED' && e.details.retryable === true);
  a.oauth2Client = { getToken: async () => { throw new Error('redirect_uri_mismatch'); } };
  await assert.rejects(() => a.exchangeCode({ code: 'x', code_verifier: 'v' }),
    (e) => e.code === 'AUTH_FAILED' && e.details.retryable === false);
});

test('startAuth / completeAuth are wrappers that throw INVALID_ARGS', async () => {
  const a = new GoogleDriveAdapter();
  await assert.rejects(() => a.startAuth(), (e) => e.code === 'INVALID_ARGS' && /aifs_authenticate/.test(e.message));
  await assert.rejects(() => a.completeAuth('4/abc'), (e) => e.code === 'INVALID_ARGS' && /aifs_authenticate/.test(e.message));
});

test('the in-process callback server and bare-code extraction are gone', () => {
  const a = new GoogleDriveAdapter();
  for (const name of ['_extractAuthCode', '_startCallbackServer', '_stopCallbackServer', '_capturedAuthCode', '_callbackServer', '_isSandboxedEnv']) {
    assert.equal(name in a, false, `${name} must not exist on the adapter`);
    assert.equal(name in gdriveModule, false, `${name} must not be exported`);
  }
  assert.equal(typeof a.clearSignInSecrets, 'function');
  assert.equal(typeof a.withCredentialLock, 'function');
});
