// One commit of the box in the bare data git dir, written with git fast-import (docs/design/boxes.md, "Data
// repository"). Every file is masked before git sees it; secret files go in as templates without values; regenerable
// paths and nested .git dirs stay out.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { globToRegExp } from '../config/capabilities.js';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { atomicWrite, exists, readJsonIfExists } from '../core/fsutil.js';
import { loadSqlite } from '../runtime/db.js';
import { knownForms, maskBuffer, PATTERNS } from './mask.js';
import { harvest, secretKind, template } from './secret-files.js';

export const MAX_FILE_BYTES = 95 * 1024 * 1024;
export const EXCLUDE_FILE = 'data-exclude';
// Globs of files that are saved as they are but for the known secret values: nothing in them is taken for a secret
// by its looks. The owner's list, for working files in which a look-alike that is masked would be a loss.
export const EXACT_FILE = 'data-exact';
export const DEFAULT_EXCLUDES = ['**/node_modules/**', '**/.venv/**', '**/__pycache__/**', '**/.gradle/**',
  'internal/home/.cache/**', 'internal/home/.npm/**', '**/.local/share/minions/projects/*/host/state/cache/**',
  // What Claude Code downloads again by itself: its catalogs, and the skills of the owner's account.
  'internal/home/.claude/cache/**', 'internal/home/.claude/skills/synced/**', 'internal/home/.claude/plugins/marketplaces/**'];
export const BRANCH = 'refs/heads/main';
const PENDING = 'refs/minions/pending';
const CACHE = 'minions-snapshot.json';
const RACY_MS = 2000;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

interface Entry { path: string; abs: string; kind: 'file' | 'link' | 'sqlite' | 'whole' | 'structured'; mode: string; size: number; mtimeMs: number; ctimeMs: number; ino: number }
type CacheRow = [size: number, mtimeMs: number, ctimeMs: number, ino: number, sha: string];
interface Cache { fingerprint: string; files: Record<string, CacheRow> }

export type LeftOut = Record<string, { count: number; paths: string[] }>;
export interface SnapshotResult {
  commit: string | null; changed: boolean;
  files: number; read: number; masked: number; excluded: number; secretFiles: number; unreadable: number;
  /** Of the files read this time, those saved as they are but for the known values (data-exact). */
  exact: number;
  leftOut: LeftOut;
}
const LEFT_OUT_PATHS = 20;

const git = (gitDir: string, args: string[], allowFailure = false) => run('git', ['--git-dir', gitDir, ...args], { allowFailure });

export async function ensureDataRepo(gitDir: string, runner: Runner = run): Promise<void> {
  if (await exists(join(gitDir, 'HEAD'))) return;
  await runner('git', ['init', '--bare', '--quiet', '--initial-branch=main', gitDir]);
}

async function globsOf(file: string): Promise<string[]> {
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { /* none */ }
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

// The built-in list comes last: a `!` line of the owner's cannot bring back what it leaves out.
export async function readExcludes(boxDir: string): Promise<string[]> {
  return [...await globsOf(join(boxDir, EXCLUDE_FILE)), ...DEFAULT_EXCLUDES];
}

// How a list of globs leaves paths out. The last line that matches a path decides, and a line that starts with
// `!` keeps what an earlier line left out: `internal/tmp/**`, then `!internal/tmp/claude-*/**`.
export function excluder(rules: readonly string[]) {
  const parsed = rules.map((r) => (r.startsWith('!') ? { keep: true, glob: r.slice(1) } : { keep: false, glob: r }));
  const keeps = parsed.filter((r) => r.keep).map((r) => r.glob.split('/'));
  const rule = (path: string): string | undefined => {
    let hit: string | undefined;
    for (const r of parsed) if (globToRegExp(r.glob).test(path)) hit = r.keep ? undefined : r.glob;
    return hit;
  };
  return {
    /** The glob that leaves this file or folder out, if one does. */
    rule: (path: string, isDir: boolean) => rule(path) ?? (isDir ? rule(`${path}/`) : undefined),
    /** Whether a `!` line may keep something inside this folder: then it is walked although it is left out. */
    keepsBelow: (dir: string) => {
      const parts = dir.split('/');
      return keeps.some((g) => {
        for (let i = 0; i < parts.length; i++) {
          if (g[i] === '**') return true;
          if (g[i] === undefined || !globToRegExp(g[i]!).test(parts[i]!)) return false;
        }
        return g.length > parts.length;
      });
    },
  };
}

async function walk(boxDir: string, excludes: string[]) {
  const entries: Entry[] = [];
  const secrets: { abs: string; kind: 'whole' | 'structured' }[] = [];
  const oversized: string[] = [];
  const leftOut: LeftOut = {};
  let excluded = 0, unreadable = 0;
  const leave = (why: string, path: string) => {
    const r = (leftOut[why] ??= { count: 0, paths: [] });
    r.count++;
    if (r.paths.length < LEFT_OUT_PATHS) r.paths.push(path);
  };
  const rules = excluder(excludes);
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let names: string[];
    try { names = (await readdir(join(boxDir, rel))).sort(); } catch { unreadable++; leave('unreadable', `${rel}/`); continue; }
    const here: Entry[] = [];
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name;
      if (name.toLowerCase() === '.git') { leave('nested .git', path); continue; }
      const abs = join(boxDir, path);
      let st;
      try { st = await lstat(abs); } catch { unreadable++; leave('unreadable', path); continue; }
      const glob = rules.rule(path, st.isDirectory());
      if (glob && !(st.isDirectory() && rules.keepsBelow(path))) { excluded++; leave(glob, st.isDirectory() ? `${path}/` : path); continue; }
      if (st.isDirectory()) { stack.push(path); continue; }
      const secret = secretKind(path);
      if (secret === 'unread') { leave('SSH and GPG keys', path); continue; }
      if (!st.isFile() && (secret || !st.isSymbolicLink())) { leave('not a regular file', path); continue; }
      if (st.size > MAX_FILE_BYTES) { oversized.push(path); continue; }
      if (secret) secrets.push({ abs, kind: secret });
      const mode = st.isSymbolicLink() ? '120000' : st.mode & 0o100 ? '100755' : '100644';
      here.push({ path, abs, kind: secret ?? (st.isSymbolicLink() ? 'link' : 'file'), mode, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino });
    }
    // A database with a live -wal file is copied consistently by SQLite; its -wal and -shm files stay out.
    const byName = new Map(here.map((e) => [e.path, e]));
    for (const e of here) {
      if (e.kind !== 'file' || !byName.has(`${e.path}-wal`) || !(await isSqlite(e.abs))) continue;
      e.kind = 'sqlite';
      byName.delete(`${e.path}-wal`);
      byName.delete(`${e.path}-shm`);
    }
    entries.push(...byName.values());
  }
  return { entries, secrets, oversized, excluded, unreadable, leftOut };
}

async function isSqlite(abs: string): Promise<boolean> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!fh) return false;
  try {
    const head = Buffer.alloc(SQLITE_MAGIC.length);
    await fh.read(head, 0, head.length, 0);
    return head.equals(SQLITE_MAGIC);
  } finally { await fh.close(); }
}

// Opens without following a symlink and, on Linux, checks that the opened file is still inside the box: an agent
// could swap a parent directory for a link to the host between the walk and the read.
async function readInside(abs: string, boxReal: string): Promise<Buffer | null> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!fh) return null;
  try {
    if (!(await fh.stat()).isFile()) return null;
    const real = await readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
    if (real !== null && !real.startsWith(`${boxReal}/`)) return null;
    return await fh.readFile();
  } finally { await fh.close(); }
}

async function sqliteCopy(abs: string, boxReal: string): Promise<Buffer | null> {
  if (!(await realpath(abs).catch(() => '')).startsWith(`${boxReal}/`)) return null;
  const tmp = await mkdtemp(join(tmpdir(), 'minions-sqlite-'));
  try {
    const out = join(tmp, 'copy.db');
    const db = new (loadSqlite().DatabaseSync)(abs);
    try { db.prepare('VACUUM INTO ?').run(out); } finally { db.close(); }
    return await readFile(out);
  } catch { return null; } finally { await rm(tmp, { recursive: true, force: true }); }
}

const fiPath = (p: string) => (p.startsWith('"') || p.includes('\n')
  ? `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"` : p);

async function knownValues(secrets: { abs: string; kind: 'whole' | 'structured' }[], boxReal: string, extra: readonly string[]): Promise<string[]> {
  const values = new Set(extra);
  for (const s of secrets) {
    const buf = await readInside(s.abs, boxReal);
    if (buf) for (const v of harvest(buf.toString('utf8'), s.kind)) values.add(v);
  }
  return [...values];
}

export async function boxSecrets(boxDir: string): Promise<string[]> {
  const boxReal = await realpath(boxDir).catch(() => null);
  if (!boxReal) return [];
  return knownValues((await walk(boxReal, await readExcludes(boxReal))).secrets, boxReal, []);
}

export async function snapshot(o: { boxDir: string; gitDir: string; known?: readonly string[]; now?: () => Date }): Promise<SnapshotResult> {
  const now = o.now ?? (() => new Date());
  const started = now().getTime();
  const boxReal = await realpath(o.boxDir).catch(() => {
    throw new MinionsError('PRECONDITION', `No box at ${o.boxDir} yet.`, 'A box is created when the project\'s container is set up.');
  });
  const tree = await walk(boxReal, await readExcludes(boxReal));
  if (tree.oversized.length) {
    throw new MinionsError('PRECONDITION', `The data sync stopped: ${tree.oversized.length} file(s) over 95 MB (GitHub refuses 100 MB).`,
      `Remove them, or add a glob for each to ${join(o.boxDir, EXCLUDE_FILE)} (one per line).`, { files: tree.oversized });
  }
  const forms = knownForms(await knownValues(tree.secrets, boxReal, o.known ?? []));
  const exact = await globsOf(join(boxReal, EXACT_FILE));
  const isExact = (path: string) => exact.some((g) => globToRegExp(g).test(path));
  const fingerprint = createHash('sha256').update(JSON.stringify([forms, PATTERNS.map(([n, r]) => [n, r.source, r.flags]), String(template), exact])).digest('hex');
  await ensureDataRepo(o.gitDir);
  const cachePath = join(o.gitDir, CACHE);
  const cached = await readJsonIfExists<Cache>(cachePath).catch(() => undefined);
  const cache = cached?.fingerprint === fingerprint ? cached.files : {};

  const parent = (await git(o.gitDir, ['rev-parse', '--verify', '--quiet', `${BRANCH}^{commit}`], true)).stdout.trim() || null;
  const tmp = await mkdtemp(join(tmpdir(), 'minions-snapshot-'));
  try {
    const marksFile = join(tmp, 'marks');
    const child = spawn('git', ['--git-dir', o.gitDir, 'fast-import', '--quiet', '--done', `--export-marks=${marksFile}`], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.stdin.on('error', () => { /* reported through the exit code */ });
    const exited = once(child, 'close');
    const write = async (chunk: string | Buffer) => { if (!child.stdin.write(chunk)) await Promise.race([once(child.stdin, 'drain'), exited]); };

    const lines: string[] = [];
    const marks = new Map<number, Entry>();
    const files: Record<string, CacheRow> = {};
    const fresh = (e: Entry) => e.kind !== 'sqlite' && e.mtimeMs < started - RACY_MS && e.ctimeMs < started - RACY_MS;
    let read = 0, masked = 0, kept = 0, unreadable = tree.unreadable;
    try {
      for (const e of tree.entries) {
        const hit = e.kind === 'sqlite' ? undefined : cache[e.path];
        if (hit && hit[0] === e.size && hit[1] === e.mtimeMs && hit[2] === e.ctimeMs && hit[3] === e.ino) {
          lines.push(`M ${e.mode} ${hit[4]} ${fiPath(e.path)}`);
          if (fresh(e)) files[e.path] = hit;
          continue;
        }
        let raw = e.kind === 'link' ? Buffer.from(await readlink(e.abs).catch(() => ''))
          : e.kind === 'sqlite' ? await sqliteCopy(e.abs, boxReal) : await readInside(e.abs, boxReal);
        if (raw && (e.kind === 'whole' || e.kind === 'structured')) raw = Buffer.from(template(raw.toString('utf8'), e.kind, e.path));
        if (!raw || (e.kind === 'link' && !raw.length)) {
          // Keep the last stored version rather than drop a file that could not be read this time.
          unreadable++;
          const r = (tree.leftOut.unreadable ??= { count: 0, paths: [] });
          r.count++;
          if (r.paths.length < LEFT_OUT_PATHS) r.paths.push(e.path);
          if (hit) lines.push(`M ${e.mode} ${hit[4]} ${fiPath(e.path)}`);
          continue;
        }
        // A secret file's template is never among the exact ones: its values are gone before this.
        const asIs = (e.kind === 'file' || e.kind === 'sqlite') && isExact(e.path);
        const m = maskBuffer(raw, forms, !asIs);
        read++;
        if (m.masked) masked++;
        if (asIs) kept++;
        const mark = marks.size + 1;
        marks.set(mark, e);
        await write(`blob\nmark :${mark}\ndata ${m.data.length}\n`);
        await write(m.data);
        await write('\n');
        lines.push(`M ${e.mode} :${mark} ${fiPath(e.path)}`);
      }
      const message = `Snapshot ${new Date(started).toISOString()}\n`;
      await write(`commit ${PENDING}\ncommitter minions <minions@localhost> ${Math.floor(started / 1000)} +0000\ndata ${Buffer.byteLength(message)}\n${message}`);
      if (parent) await write(`from ${parent}\n`);
      await write('deleteall\n');
      for (const l of lines) await write(`${l}\n`);
      await write('\ndone\n');
      child.stdin.end();
    } catch (e) {
      child.kill();
      throw e;
    }
    const [code] = await exited;
    if (code !== 0) throw new MinionsError('INTERNAL', `git fast-import failed: ${stderr.trim().slice(-500)}`);
    const pending = (await git(o.gitDir, ['rev-parse', PENDING])).stdout.trim();
    const same = parent !== null && (await git(o.gitDir, ['rev-parse', `${pending}^{tree}`])).stdout.trim()
      === (await git(o.gitDir, ['rev-parse', `${parent}^{tree}`])).stdout.trim();
    if (!same) await git(o.gitDir, ['update-ref', BRANCH, pending, parent ?? '']);
    await git(o.gitDir, ['update-ref', '-d', PENDING]);

    for (const l of (await readFile(marksFile, 'utf8').catch(() => '')).split('\n')) {
      const [m, sha] = l.split(' ');
      const e = m ? marks.get(Number(m.slice(1))) : undefined;
      if (e && sha && fresh(e)) files[e.path] = [e.size, e.mtimeMs, e.ctimeMs, e.ino, sha];
    }
    await atomicWrite(cachePath, JSON.stringify({ fingerprint, files }), { mode: 0o600 });
    return {
      commit: same ? parent : pending, changed: !same, files: lines.length, read, masked, exact: kept,
      excluded: tree.excluded, secretFiles: tree.secrets.length, unreadable, leftOut: tree.leftOut,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
