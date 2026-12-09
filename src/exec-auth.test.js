// 2.13.0 (core 4.3.0 part A §3.4, §3.8): aifs_authenticate and aifs_auth_status through the
// executor, as child processes (`node src/exec.mjs ...`) against a temp install, sandboxed
// (AIFS_SANDBOXED=1, so the paste flow: no listener). Only what needs no Google endpoint is
// covered here: google-auth-library's token calls can't be pointed at a local stub from outside
// the process; the exchange itself is covered by adapters/gdrive-signin.test.js with getToken
// stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXEC = path.join(here, 'exec.mjs');

async function install() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gd-exec-auth-'));
  const creds = path.join(root, '.agent-index', 'credentials');
  await mkdir(creds, { recursive: true });
  await writeFile(path.join(root, 'agent-index.json'), JSON.stringify({
    remote_filesystem: {
      backend: 'gdrive',
      connection: { client_id: 'C-EXEC.apps.googleusercontent.com', client_secret: 'S-EXEC', drive_id: 'D-EXEC' },
      auth: { method: 'per-member', credential_store: '.agent-index/credentials/' },
    },
  }));
  const run = (tool, args) => {
    const argv = ['--no-warnings', EXEC, tool];
    if (args !== undefined) argv.push(JSON.stringify(args));
    const r = spawnSync(process.execPath, argv, {
      encoding: 'utf8',
      env: {
        ...process.env,
        AIFS_CONFIG_PATH: path.join(root, 'agent-index.json'),
        AIFS_SANDBOXED: '1',
        HTTPS_PROXY: '', https_proxy: '', AIFS_VERBOSE: '',
      },
    });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { out = { raw: r.stdout, stderr: r.stderr }; }
    return { code: r.status, out, stderr: r.stderr };
  };
  const recordText = async () => { try { return await readFile(path.join(creds, 'pending-auth.json'), 'utf8'); } catch { return null; } };
  const record = async () => { const t = await recordText(); return t ? JSON.parse(t) : null; };
  return { root, creds, run, record, recordText, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('exec: start writes a schema-2 record with state and code_verifier (status awaiting_code); a second start returns the same link', async () => {
  const t = await install();
  try {
    const r1 = t.run('aifs_authenticate', { action: 'start' });
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.out.status, 'awaiting_code');
    assert.equal(r1.out.flow, 'paste');
    assert.match(r1.out.member_message, /whole address/);
    const rec = await t.record();
    assert.equal(rec.schema, 2); assert.equal(rec.backend, 'gdrive'); assert.equal(rec.status, 'pending');
    assert.equal(typeof rec.state, 'string'); assert.ok(rec.state.length >= 43);
    assert.equal(typeof rec.code_verifier, 'string'); assert.ok(rec.code_verifier.length >= 43);
    assert.equal(rec.link, r1.out.auth_url);
    const u = new URL(rec.link);
    assert.equal(u.searchParams.get('state'), rec.state);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:3939/callback');
    const r2 = t.run('aifs_authenticate', { action: 'start' });
    assert.equal(r2.code, 0);
    assert.equal(r2.out.auth_url, r1.out.auth_url);
    assert.equal(r2.out.reused, true);
  } finally { await t.cleanup(); }
});

test('exec: a bare code is refused (whole_url_required); nothing exchanged, the record untouched', async () => {
  const t = await install();
  try {
    const none = t.run('aifs_authenticate', { auth_code: '4/0Abc' });
    assert.equal(none.code, 1);
    assert.equal(none.out.error, 'AUTH_FAILED'); assert.equal(none.out.reason, 'whole_url_required');
    assert.equal(none.out.pending_kept, false);
    t.run('aifs_authenticate', { action: 'start' });
    const before = await t.recordText();
    const r = t.run('aifs_authenticate', { action: 'complete', auth_code: '4/0Abc' });
    assert.equal(r.code, 1);
    assert.equal(r.out.error, 'AUTH_FAILED');
    assert.equal(r.out.reason, 'whole_url_required'); assert.equal(r.out.pending_kept, true);
    assert.equal(await t.recordText(), before, 'record unchanged');
  } finally { await t.cleanup(); }
});

test('exec: a whole address with another state is state_mismatch, pending kept, the link shown again', async () => {
  const t = await install();
  try {
    const s = t.run('aifs_authenticate', { action: 'start' });
    const before = await t.recordText();
    const r = t.run('aifs_authenticate', { action: 'complete', auth_code: 'http://localhost:3939/callback?code=4/0Abc&state=not-the-state' });
    assert.equal(r.code, 1);
    assert.equal(r.out.error, 'AUTH_FAILED'); assert.equal(r.out.reason, 'state_mismatch');
    assert.equal(r.out.pending_kept, true); assert.equal(r.out.auth_url, s.out.auth_url);
    assert.equal(await t.recordText(), before, 'record unchanged');
  } finally { await t.cleanup(); }
});

test('exec: aifs_auth_status with no credential says needs_auth true and bootstrap needs_auth', async () => {
  const t = await install();
  try {
    const st = t.run('aifs_auth_status');
    assert.equal(st.code, 0);
    assert.equal(st.out.authenticated, false); assert.equal(st.out.reason, 'no_credential'); assert.equal(st.out.needs_auth, true);
    assert.equal(st.out.bootstrap, 'needs_auth');
  } finally { await t.cleanup(); }
});
