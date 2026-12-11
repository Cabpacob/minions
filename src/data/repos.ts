// Unpushed commits of the git repositories inside the box (docs/design/boxes.md, step 2.5). Their branches and
// tags travel to the data repository as refs/heads/code/<repository>/... through a bundle that git inside the box
// writes: the host never runs git in a repository an agent controls. A repository whose new commits hold a known
// secret value is held back, because a commit cannot be masked.
import { execFile, spawn } from 'node:child_process';
import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { run, type Runner, type RunResult } from '../core/exec.js';
import { atomicWrite, copyRegularFileNoFollow, readJsonIfExists } from '../core/fsutil.js';
import { knownForms } from './mask.js';
import { excluder } from './snapshot.js';

/** Runs `git -C <dir inside the box> <args>` inside the box. */
export type BoxGit = (dir: string, args: string[]) => Promise<RunResult>;
export interface RepoEntry { path: string; slug: string; head: string | null; remotes: Record<string, string> }
export interface ReposResult { repos: number; updated: string[]; held: { path: string; reason: string }[] }

export const MANIFEST = 'repos.json';
const BUNDLE = 'minions-export.bundle';
const INCOMING = 'refs/minions/incoming';
const MOUNTS: [string, string][] = [['internal/home', '/home/agent'], ['internal/workspace', '/workspace'], ['internal/tmp', '/tmp']];
const execFileP = promisify(execFile);

export function containerPath(rel: string): string | null {
  for (const [host, box] of MOUNTS) if (rel === host || rel.startsWith(`${host}/`)) return box + rel.slice(host.length);
  return null;
}

// A ref name may not hold some characters, nor a component that starts with a dot.
export const slugOf = (rel: string): string => rel.replace(/^internal\//, '').split('/')
  .map((c) => c.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\./, '_').replace(/\.lock$/, '_lock').replace(/\.\.+/g, '_')).join('/');

export async function findRepos(boxDir: string, excludes: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const rules = excluder(excludes);
  const skip = (p: string) => rules.rule(p, true) !== undefined && !rules.keepsBelow(p);
  const stack = ['internal'];
  while (stack.length) {
    const rel = stack.pop()!;
    const names = await readdir(join(boxDir, rel)).catch(() => [] as string[]);
    for (const name of names.sort()) {
      const path = `${rel}/${name}`;
      const st = await lstat(join(boxDir, path)).catch(() => null);
      if (!st?.isDirectory()) continue;
      if (name === '.git') { if (rules.rule(rel, true) === undefined) out.push(rel); }
      else if (!skip(path)) stack.push(path);
    }
  }
  return out.sort();
}

async function* blobs(gitDir: string, ids: string[]): AsyncGenerator<{ id: string; data: Buffer }> {
  const child = spawn('git', ['--git-dir', gitDir, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => { /* the reader below sees the short output */ });
  child.stdin.end(`${ids.join('\n')}\n`);
  let buf = Buffer.alloc(0);
  let need: { id: string; size: number; blob: boolean } | null = null;
  for await (const chunk of child.stdout) {
    buf = Buffer.concat([buf, chunk as Buffer]);
    for (;;) {
      if (!need) {
        const nl = buf.indexOf(10);
        if (nl < 0) break;
        const [id, type, size] = buf.subarray(0, nl).toString().split(' ');
        buf = buf.subarray(nl + 1);
        if (!id || type === undefined || size === undefined) continue;
        need = { id, size: Number(size), blob: type === 'blob' };
      }
      if (buf.length < need.size + 1) break;
      if (need.blob) yield { id: need.id, data: buf.subarray(0, need.size) };
      buf = buf.subarray(need.size + 1);
      need = null;
    }
  }
}

async function holdsSecret(gitDir: string, tips: string[], old: string[], forms: Buffer[], runner: Runner): Promise<string | null> {
  if (!forms.length || !tips.length) return null;
  const listed = (await runner('git', ['--git-dir', gitDir, 'rev-list', '--objects', ...tips, '--not', ...old])).stdout.split('\n').filter(Boolean);
  const paths = new Map(listed.map((l) => [l.slice(0, 40), l.slice(41)] as const));
  for await (const { id, data } of blobs(gitDir, [...paths.keys()])) {
    if (forms.some((f) => data.includes(f))) return paths.get(id) || 'a file';
  }
  return null;
}

const withoutCredentials = (url: string) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');

export async function exportRepos(o: { boxDir: string; gitDir: string; excludes: readonly string[]; known: Iterable<string>; inBox: BoxGit; runner?: Runner }): Promise<ReposResult> {
  const runner = o.runner ?? run;
  const git = (args: string[], allowFailure = false) => runner('git', ['--git-dir', o.gitDir, ...args], { allowFailure });
  const forms = knownForms(o.known).map((f) => Buffer.from(f, 'latin1'));
  const tmp = await mkdtemp(join(tmpdir(), 'minions-repos-'));
  const entries: RepoEntry[] = [];
  const result: ReposResult = { repos: 0, updated: [], held: [] };
  try {
    for (const path of await findRepos(o.boxDir, o.excludes)) {
      const dir = containerPath(path);
      if (!dir) continue;
      const slug = slugOf(path);
      result.repos++;
      const head = (await o.inBox(dir, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim() || (await o.inBox(dir, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim() || null;
      const remotes: Record<string, string> = {};
      for (const line of (await o.inBox(dir, ['remote', '-v'])).stdout.split('\n')) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line);
        if (m) remotes[m[1]!] = withoutCredentials(m[2]!);
      }
      entries.push({ path, slug, head, remotes });

      const old = [...new Set((await git(['for-each-ref', '--format=%(objectname)', `refs/heads/code/${slug}/`, `refs/tags/code/${slug}/`])).stdout.split('\n').filter(Boolean))];
      const stale = (await git(['for-each-ref', '--format=delete %(refname)', `${INCOMING}/`])).stdout;
      if (stale) await runner('git', ['--git-dir', o.gitDir, 'update-ref', '--stdin'], { input: stale });
      const boxFile = join(o.boxDir, 'internal', 'tmp', BUNDLE);
      await rm(boxFile, { force: true });
      // Only what the data repository lacks; a tip the box no longer has (rewritten history) means a full bundle.
      let made = await o.inBox(dir, ['bundle', 'create', `/tmp/${BUNDLE}`, '--all', ...(old.length ? ['--not', ...old] : [])]);
      if (made.code !== 0 && old.length && !/empty bundle/i.test(made.stderr)) made = await o.inBox(dir, ['bundle', 'create', `/tmp/${BUNDLE}`, '--all']);
      if (made.code !== 0) { await rm(boxFile, { force: true }); continue; }
      const bundle = join(tmp, BUNDLE);
      await rm(bundle, { force: true });
      await copyRegularFileNoFollow(boxFile, bundle);
      await rm(boxFile, { force: true });

      await git(['fetch', '--quiet', '--no-tags', bundle, `+refs/heads/*:${INCOMING}/heads/*`, `+refs/tags/*:${INCOMING}/tags/*`]);
      await git(['fetch', '--quiet', '--no-tags', bundle, `+refs/stash:${INCOMING}/heads/_stash`], true);
      const incoming = (await git(['for-each-ref', '--format=%(objectname) %(refname)', `${INCOMING}/`])).stdout.split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]);
      const secret = await holdsSecret(o.gitDir, [...new Set(incoming.map(([sha]) => sha))], old, forms, runner);
      const updates = incoming.map(([sha, ref]) => `${secret ? '' : `update ${ref.replace(`${INCOMING}/heads/`, `refs/heads/code/${slug}/`).replace(`${INCOMING}/tags/`, `refs/tags/code/${slug}/`)} ${sha}\n`}delete ${ref}\n`).join('');
      await runner('git', ['--git-dir', o.gitDir, 'update-ref', '--stdin'], { input: updates });
      if (secret) result.held.push({ path, reason: `a new commit holds a known secret value (${secret}); take it out of the history, then sync again` });
      else if (incoming.length) result.updated.push(path);
    }
    await atomicWrite(join(o.boxDir, MANIFEST), `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    return result;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// True when `masked` is `original` with nothing changed but masks written over some bytes.
export function onlyMasksDiffer(original: Buffer, masked: Buffer): boolean {
  if (original.length !== masked.length || original.equals(masked)) return false;
  const inMask = new Uint8Array(masked.length);
  for (const m of masked.toString('latin1').matchAll(/\[REDACTED\**\]|\*+/g)) inMask.fill(1, m.index, m.index + m[0].length);
  for (let i = 0; i < original.length; i++) if (original[i] !== masked[i] && !inMask[i]) return false;
  return true;
}

/** Recreates the repositories named by the restored box's manifest from the data repository's code refs. */
export async function restoreRepos(boxDir: string, gitDir: string, runner: Runner = run): Promise<string[]> {
  const entries = (await readJsonIfExists<RepoEntry[]>(join(boxDir, MANIFEST)).catch(() => undefined)) ?? [];
  const restored: string[] = [];
  for (const e of entries) {
    const abs = join(boxDir, e.path);
    if (await lstat(join(abs, '.git')).catch(() => null)) continue;
    const git = (args: string[], allowFailure = false) => runner('git', ['-C', abs, ...args], { allowFailure });
    await runner('git', ['init', '--quiet', abs]);
    // --update-head-ok: the new repository's unborn branch may be one of the branches that come in.
    await git(['fetch', '--quiet', '--no-tags', '--update-head-ok', gitDir, `+refs/heads/code/${e.slug}/*:refs/heads/*`, `+refs/tags/code/${e.slug}/*:refs/tags/*`]);
    const stash = (await git(['rev-parse', '-q', '--verify', 'refs/heads/_stash'], true)).stdout.trim();
    if (stash) await runner('git', ['-C', abs, 'update-ref', '--stdin'], { input: `update refs/stash ${stash}\ndelete refs/heads/_stash\n` });
    if (e.head?.startsWith('refs/')) await git(['symbolic-ref', 'HEAD', e.head]);
    else if (e.head) await git(['update-ref', '--no-deref', 'HEAD', e.head], true);
    for (const [name, url] of Object.entries(e.remotes)) await git(['remote', 'add', name, url], true);
    if ((await git(['rev-parse', '-q', '--verify', 'HEAD'], true)).code !== 0) { restored.push(e.path); continue; }
    // The index follows HEAD and the files stay as the snapshot has them: uncommitted work shows up as modified.
    await git(['reset', '--quiet']);
    // A tracked file that differs from HEAD only by masks was not edited: the snapshot masked it. Take HEAD's.
    for (const file of (await git(['diff', '--name-only', '-z'])).stdout.split('\0').filter(Boolean)) {
      const target = join(abs, file);
      const st = await lstat(target).catch(() => null);
      if (!st?.isFile()) continue;
      const original = (await execFileP('git', ['-C', abs, 'cat-file', 'blob', `HEAD:${file}`], { encoding: 'buffer', maxBuffer: 1 << 30 }).catch(() => null))?.stdout;
      if (original && onlyMasksDiffer(original, await readFile(target))) await writeFile(target, original);
    }
    restored.push(e.path);
  }
  return restored;
}
