// A small in-memory Google Drive for the gdrive adapter's write and permission tests
// (core 4.3.0 part E §3.13). Test-only: never imported by the executor or the bundle.
//
// Files: { id, name, parents, mimeType, trashed, createdTime, revisions: [{ id, md5Checksum,
// size, modifiedTime, keepForever, lastModifyingUser, b64 }] }. Every media update or create
// appends a revision, as Drive does for blob files; revisions are listed oldest first.
//
// stub.hooks[op](params, n)       runs before op ('files.update', 'files.get', ...); n counts
//                                 calls of that op from 1. It may throw (the op fails), change
//                                 the store (stub.foreignWrite) or return a value (the op's result).
// stub.after[op](params, n, res)  runs after op succeeded.
// stub.calls                      [{ op, params }] in call order.
// stub.tear                       { mode: 'short' | 'corrupt', times } stores the next update(s)
//                                 torn while reporting the full size (a torn commit).
// With stateFile, the store lives in a JSON file (two processes can share it).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

export const FOLDER = 'application/vnd.google-apps.folder';
const md5 = (buf) => createHash('md5').update(buf).digest('hex');

export function driveError(code, reason, message) {
  const e = new Error(message || `stub ${code}${reason ? ` ${reason}` : ''}`);
  e.code = code;
  if (reason) e.errors = [{ reason }];
  e.response = { status: code, data: { error: { code, errors: reason ? [{ reason }] : [] } } };
  return e;
}

async function bodyBytes(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf-8');
  if (Buffer.isBuffer(body)) return body;
  const chunks = [];
  for await (const c of body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

export function createDriveStub({ stateFile = null } = {}) {
  let mem = { seq: 0, clock: Date.parse('2026-01-01T00:00:00Z'), files: {} };
  const load = () => {
    if (!stateFile) return mem;
    try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { return { seq: 0, clock: Date.parse('2026-01-01T00:00:00Z'), files: {} }; }
  };
  const save = (s) => {
    if (!stateFile) { mem = s; return; }
    const tmp = `${stateFile}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, stateFile);
  };
  const tx = (fn) => { const s = load(); const r = fn(s); save(s); return r; };
  const tick = (s) => { s.clock += 1000; return new Date(s.clock).toISOString(); };
  const nextId = (s, p) => `${p}${++s.seq}`;

  const stub = {
    hooks: {},
    after: {},
    calls: [],
    counts: {},
    tear: null,
    state: () => load(),

    addFolder(name, parent = 'root', { id, trashed = false, createdTime } = {}) {
      return tx((s) => {
        const fid = id || nextId(s, 'D');
        s.files[fid] = { id: fid, name, parents: [parent], mimeType: FOLDER, trashed, createdTime: createdTime || tick(s), revisions: [] };
        return fid;
      });
    },
    addFile(name, parent = 'root', text = '', { id, trashed = false, createdTime, author = 'owner@example.com', mimeType = 'text/plain' } = {}) {
      return tx((s) => {
        const fid = id || nextId(s, 'F');
        const when = createdTime || tick(s);
        const bytes = Buffer.from(text, 'utf-8');
        s.files[fid] = {
          id: fid, name, parents: [parent], mimeType, trashed, createdTime: when,
          revisions: [{ id: nextId(s, 'r'), md5Checksum: md5(bytes), size: String(bytes.length), modifiedTime: when, keepForever: false, lastModifyingUser: { emailAddress: author }, b64: bytes.toString('base64') }],
        };
        return fid;
      });
    },
    /** Another writer's save (not through the adapter): a new head revision. Returns its id. */
    foreignWrite(fileId, text, author = 'other@example.com') {
      return tx((s) => {
        const f = s.files[fileId];
        const bytes = Buffer.from(text, 'utf-8');
        const rid = nextId(s, 'x');
        f.revisions.push({ id: rid, md5Checksum: md5(bytes), size: String(bytes.length), modifiedTime: tick(s), keepForever: false, lastModifyingUser: { emailAddress: author }, b64: bytes.toString('base64') });
        return rid;
      });
    },
    trash(fileId) { tx((s) => { s.files[fileId].trashed = true; }); },
    rename(fileId, name) { tx((s) => { s.files[fileId].name = name; }); },
    file(fileId) { return load().files[fileId]; },
    head(fileId) { const f = load().files[fileId]; return f && f.revisions[f.revisions.length - 1]; },
    headText(fileId) { const h = stub.head(fileId); return h ? Buffer.from(h.b64, 'base64').toString('utf-8') : null; },
    named(name) { return Object.values(load().files).filter((f) => f.name === name); },
    count(op) { return stub.calls.filter((c) => c.op === op).length; },
  };

  const meta = (f) => {
    const h = f.revisions[f.revisions.length - 1];
    return {
      id: f.id, name: f.name, parents: f.parents, mimeType: f.mimeType, trashed: f.trashed,
      createdTime: f.createdTime, headRevisionId: h ? h.id : undefined,
      md5Checksum: h ? h.md5Checksum : undefined, size: h ? h.size : undefined,
      driveId: f.driveId, capabilities: f.capabilities || { canEdit: true, canAddChildren: true, canShare: true },
    };
  };

  async function run(op, params, impl) {
    stub.calls.push({ op, params });
    stub.counts[op] = (stub.counts[op] || 0) + 1;
    const n = stub.counts[op];
    if (stub.hooks[op]) {
      const r = await stub.hooks[op](params, n);
      if (r !== undefined) return r;
    }
    const res = await impl();
    if (stub.after[op]) await stub.after[op](params, n, res);
    return res;
  }

  const addRevision = (s, f, bytes, reportedBytes) => {
    const rid = nextId(s, 'r');
    f.revisions.push({ id: rid, md5Checksum: md5(bytes), size: String(bytes.length), modifiedTime: tick(s), keepForever: false, lastModifyingUser: { emailAddress: 'me@example.com' }, b64: bytes.toString('base64') });
    return { id: f.id, mimeType: f.mimeType, headRevisionId: rid, size: String(reportedBytes.length), md5Checksum: md5(reportedBytes) };
  };
  const torn = (bytes) => {
    if (!stub.tear || !(stub.tear.times > 0)) return bytes;
    stub.tear.times--;
    if (stub.tear.mode === 'corrupt') { const b = Buffer.from(bytes); for (let k = Math.max(0, b.length - 6); k < b.length; k++) b[k] = 0x78; return b; }
    return bytes.subarray(0, Math.max(0, bytes.length - 5));
  };

  stub.drive = {
    files: {
      get: (params, opts) => run('files.get', params, async () => {
        const f = load().files[params.fileId];
        if (!f) throw driveError(404, 'notFound');
        if (params.alt === 'media') {
          const h = f.revisions[f.revisions.length - 1];
          return { data: h ? Buffer.from(h.b64, 'base64') : Buffer.alloc(0) };
        }
        return { data: meta(f) };
      }),
      list: (params) => run('files.list', params, async () => {
        const q = params.q || '';
        const parent = /'([^']+)' in parents/.exec(q)?.[1];
        const nameM = /name = '((?:[^'\\]|\\.)*)'/.exec(q);
        const name = nameM ? nameM[1].replace(/\\'/g, "'") : null;
        const folderOnly = /mimeType = 'application\/vnd\.google-apps\.folder'/.test(q);
        let files = Object.values(load().files).filter((f) => !f.trashed
          && (!parent || f.parents.includes(parent))
          && (name === null || f.name === name)
          && (!folderOnly || f.mimeType === FOLDER));
        if (params.orderBy === 'createdTime') files.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
        if (params.pageSize) files = files.slice(0, params.pageSize);
        return { data: { files: files.map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, createdTime: f.createdTime, headRevisionId: meta(f).headRevisionId })) } };
      }),
      update: (params) => run('files.update', params, async () => {
        const bytes = await bodyBytes(params.media?.body);
        return tx((s) => {
          const f = s.files[params.fileId];
          if (!f) throw driveError(404, 'notFound');
          if (bytes === null) return { data: { ...meta(f), metadataOnly: true } }; // finding 144: no media sent
          return { data: addRevision(s, f, torn(bytes), bytes) };
        });
      }),
      create: (params) => run('files.create', params, async () => {
        const bytes = params.media ? await bodyBytes(params.media.body) : null;
        return tx((s) => {
          const rb = params.requestBody || {};
          const isFolder = rb.mimeType === FOLDER;
          const fid = nextId(s, isFolder ? 'D' : 'F');
          const f = { id: fid, name: rb.name, parents: rb.parents || ['root'], mimeType: rb.mimeType || params.media?.mimeType || 'text/plain', trashed: false, createdTime: tick(s), revisions: [] };
          s.files[fid] = f;
          if (bytes !== null) return { data: addRevision(s, f, torn(bytes), bytes) };
          return { data: { id: fid, mimeType: f.mimeType } };
        });
      }),
    },
    revisions: {
      list: (params) => run('revisions.list', params, async () => {
        const f = load().files[params.fileId];
        if (!f) throw driveError(404, 'notFound');
        return { data: { revisions: f.revisions.map(({ b64, ...r }) => ({ ...r })) } };
      }),
      get: (params, opts) => run('revisions.get', params, async () => {
        const f = load().files[params.fileId];
        const r = f && f.revisions.find((x) => x.id === params.revisionId);
        if (!r) throw driveError(404, 'notFound');
        if (params.alt === 'media') return { data: Buffer.from(r.b64, 'base64') };
        return { data: { id: r.id, size: r.size, md5Checksum: r.md5Checksum } };
      }),
      update: (params) => run('revisions.update', params, async () => tx((s) => {
        const r = s.files[params.fileId].revisions.find((x) => x.id === params.revisionId);
        if (!r) throw driveError(404, 'notFound');
        Object.assign(r, params.requestBody || {});
        return { data: { id: r.id, keepForever: r.keepForever } };
      })),
    },
    permissions: {
      list: (params) => run('permissions.list', params, async () => ({ data: { permissions: load().files[params.fileId]?.permissions || [] } })),
    },
  };
  return stub;
}
