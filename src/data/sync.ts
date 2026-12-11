// `minions data init|sync|status`: the box's snapshots in the project's private data repository
// (docs/design/boxes.md, "Data repository").
import { open, readdir, readFile, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { atomicWrite, ensureRealDir, readJsonIfExists } from '../core/fsutil.js';
import { credentialStoreDir, projectPaths } from '../core/paths.js';
import { createPrivate, dataRepoOf, fullName, parseGithubUrl, requirePrivate, sshUrl, visibility, type GithubRepo, type Visibility } from './github.js';
import { harvest } from './secret-files.js';
import { hostBrowserToken } from '../box/host-browser.js';
import { saveExternal } from './external.js';
import { exportRepos, type BoxGit, type ReposResult } from './repos.js';
import { boxSecrets, BRANCH, ensureDataRepo, readExcludes, snapshot, type SnapshotResult } from './snapshot.js';

export interface DataDeps { runner?: Runner; snapshot?: typeof snapshot; now?: () => Date }
export interface CodePush { repository: string; pushed: boolean; note?: string }
export interface Followed { branch: string; updated: boolean; note?: string }
export interface SyncRecord extends Partial<SnapshotResult> { at: string; pushed?: boolean; repos?: ReposResult; code?: CodePush; checkout?: Followed; error?: { code: string; message: string } }

// The project's own clone inside the box, as its code refs are named in the data repository.
export const PROJECT_CODE = 'code/workspace/repo';

const STATUS = 'minions-sync.json';
const LOCK = 'minions-sync.lock';
// A push or a fetch that the network drops must end: a sync that never returns would stop every later one.
const GIT_TIMEOUT_MS = 30 * 60_000;
export const git = (runner: Runner, gitDir: string, args: string[], allowFailure = false) =>
  runner('git', ['--git-dir', gitDir, ...args], { allowFailure, timeoutMs: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

async function mainRepo(repoPath: string, runner: Runner): Promise<GithubRepo> {
  const url = (await runner('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], { allowFailure: true })).stdout.trim();
  const repo = parseGithubUrl(url);
  if (!repo) throw new MinionsError('PRECONDITION', `The data repository needs a GitHub origin; this checkout's origin is ${url ? `'${url}'` : 'not set'}.`);
  return repo;
}

export async function dataInit(projectId: string, repoPath: string, o: DataDeps & { dryRun?: boolean } = {}) {
  const runner = o.runner ?? run;
  const paths = projectPaths(projectId);
  const data = dataRepoOf(await mainRepo(repoPath, runner));
  const was = await visibility(data, runner);
  if (was === 'public' || was === 'internal') {
    throw new MinionsError('POLICY_DENIED', `${fullName(data)} exists and is ${was}; the data repository must be private.`, 'Make it private on GitHub, then run `minions data init` again.');
  }
  if (!o.dryRun) {
    if (was === 'missing') await createPrivate(data, runner);
    await ensureRealDir(paths.boxDir);
    await ensureDataRepo(paths.dataGitDir, runner);
    const has = (await git(runner, paths.dataGitDir, ['remote'], true)).stdout.split('\n').includes('origin');
    await git(runner, paths.dataGitDir, has ? ['remote', 'set-url', 'origin', sshUrl(data)] : ['remote', 'add', 'origin', sshUrl(data)]);
    if (was === 'private') {
      // A machine that joins a project continues the snapshots the repository already has.
      await git(runner, paths.dataGitDir, ['fetch', '--quiet', '--no-tags', 'origin', `+${BRANCH}:refs/remotes/origin/main`], true);
      const rev = async (ref: string) => (await git(runner, paths.dataGitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], true)).stdout.trim();
      const remote = await rev('refs/remotes/origin/main');
      if (remote && !(await rev(BRANCH))) await git(runner, paths.dataGitDir, ['update-ref', BRANCH, remote]);
    }
  }
  return { repository: fullName(data), created: was === 'missing', dryRun: !!o.dryRun, gitDir: paths.dataGitDir, boxDir: paths.boxDir };
}

// Values the host keeps for the project outside the box: provisioned secrets, the credential file store, the
// GitHub token the sync itself uses and the token of the Playwright extension in the owner's Chrome.
export async function hostSecrets(projectId: string, runner: Runner): Promise<string[]> {
  const values: string[] = [];
  for (const dir of [projectPaths(projectId).secretsDir, join(credentialStoreDir(), projectId)]) {
    const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
    for (const name of names) {
      const file = join(dir, name);
      const st = await lstat(file).catch(() => null);
      if (st?.isFile() && st.size < 65536) values.push(...harvest(await readFile(file, 'utf8'), 'whole'));
    }
  }
  const gh = await runner('gh', ['auth', 'token'], { allowFailure: true, timeoutMs: 10_000 });
  if (gh.code === 0) values.push(...harvest(gh.stdout, 'whole'));
  const chrome = await hostBrowserToken();
  if (chrome) values.push(...harvest(chrome, 'whole'));
  return values;
}

export async function lock(dir: string): Promise<() => Promise<void>> {
  const path = join(dir, LOCK);
  for (let attempt = 0; ; attempt++) {
    try {
      const fh = await open(path, 'wx', 0o600);
      await fh.writeFile(String(process.pid));
      await fh.close();
      return () => rm(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw e;
      const pid = Number(await readFile(path, 'utf8').catch(() => ''));
      let alive = false;
      try { alive = pid > 0 && process.kill(pid, 0); } catch { alive = false; }
      if (alive) throw new MinionsError('CONFLICT', 'Another data sync of this project is running.', 'Wait for it to finish.');
      await rm(path, { force: true });
    }
  }
}

// The push target is read back from git, so the visibility check covers exactly where the push goes.
export async function pushData(gitDir: string, runner: Runner = run): Promise<string> {
  const url = (await git(runner, gitDir, ['remote', 'get-url', '--push', 'origin'], true)).stdout.trim();
  const repo = parseGithubUrl(url);
  if (!repo) throw new MinionsError('PRECONDITION', 'The data repository has no GitHub remote.', 'Run `minions data init`.');
  await requirePrivate(repo, runner);
  // Snapshots only ever move forward; a code ref follows its branch in the box, also through a rewrite.
  const refs = [`${BRANCH}:${BRANCH}`, '+refs/heads/code/*:refs/heads/code/*', '+refs/tags/code/*:refs/tags/code/*'];
  // GitHub makes the first branch of an empty repository its default: that is to be the snapshots, not a code ref.
  const first = !(await git(runner, gitDir, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], true)).stdout.trim();
  let r = first ? await git(runner, gitDir, ['push', '--quiet', 'origin', refs[0]!], true) : null;
  if (!r || r.code === 0) r = await git(runner, gitDir, ['push', '--quiet', 'origin', ...refs], true);
  if (r.code !== 0) {
    const rejected = /rejected|non-fast-forward|fetch first/.test(r.stderr);
    throw new MinionsError(rejected ? 'CONFLICT' : 'NETWORK_RETRYABLE', `Pushing to ${fullName(repo)} failed${rejected ? ': it has commits this machine does not' : ''}.`,
      rejected ? 'Another machine wrote to the data repository; nothing was overwritten.' : 'Check the network and `ssh -T git@github.com`.', { stderr: r.stderr.trim().slice(-300) });
  }
  return fullName(repo);
}

// The branches of the project's clone in the box go to the main repository by themselves only when GitHub says it
// is private, and only forward: a branch that GitHub has moved on is left alone and named.
export async function pushCode(gitDir: string, repoPath: string, runner: Runner = run): Promise<CodePush | null> {
  const main = parseGithubUrl((await runner('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], { allowFailure: true })).stdout);
  if (!main || !(await git(runner, gitDir, ['for-each-ref', '--count=1', `refs/heads/${PROJECT_CODE}/`], true)).stdout.trim()) return null;
  const repository = fullName(main);
  const seen = await visibility(main, runner).catch(() => 'unknown' as const);
  if (seen !== 'private') return { repository, pushed: false, note: seen === 'public' ? 'the repository is public: publishing needs an approval' : `its visibility is ${seen}` };
  const r = await git(runner, gitDir, ['push', '--quiet', sshUrl(main), `refs/heads/${PROJECT_CODE}/*:refs/heads/*`, `^refs/heads/${PROJECT_CODE}/_stash`, `refs/tags/${PROJECT_CODE}/*:refs/tags/*`], true);
  if (r.code === 0) return { repository, pushed: true };
  const rejected = [...r.stderr.matchAll(/! \[rejected\]\s+\S+ -> (\S+)/g)].map((m) => m[1]);
  return { repository, pushed: false, note: rejected.length ? `GitHub has other commits on ${rejected.join(', ')}; bring them into the box with \`minions box push\`` : r.stderr.trim().slice(-200) };
}

// The owner's checkout follows its branch in the box when that takes nothing away from it: the same branch is
// checked out, nothing is uncommitted, and the box's branch only adds commits. Otherwise it is left as it is.
export async function followBox(gitDir: string, repoPath: string, runner: Runner = run): Promise<Followed | null> {
  const here = (args: string[]) => runner('git', ['-C', repoPath, ...args], { allowFailure: true, timeoutMs: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const branch = (await here(['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (!branch) return null;
  const tip = (await git(runner, gitDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${PROJECT_CODE}/${branch}^{commit}`], true)).stdout.trim();
  if (!tip) return null;
  if (tip === (await here(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).stdout.trim()) return { branch, updated: false };
  if ((await here(['status', '--porcelain', '--untracked-files=no'])).stdout.trim()) return { branch, updated: false, note: 'the checkout has uncommitted changes' };
  await here(['fetch', '--quiet', '--no-tags', gitDir, `+refs/heads/${PROJECT_CODE}/${branch}:refs/remotes/box/${branch}`]);
  if ((await here(['merge-base', '--is-ancestor', 'HEAD', tip])).code !== 0) return { branch, updated: false, note: 'the checkout has commits the box does not have' };
  const merged = await here(['merge', '--quiet', '--ff-only', tip]);
  return merged.code === 0 ? { branch, updated: true } : { branch, updated: false, note: merged.stderr.trim().split('\n')[0]?.slice(0, 200) ?? 'git could not fast-forward' };
}

export async function dataSync(projectId: string, o: DataDeps & { push?: boolean; inBox?: BoxGit; repoPath?: string } = {}): Promise<SyncRecord & { repository?: string }> {
  const runner = o.runner ?? run;
  const paths = projectPaths(projectId);
  const at = (o.now ?? (() => new Date()))().toISOString();
  await ensureRealDir(paths.dir);
  const unlock = await lock(paths.dir);
  const record: SyncRecord = { at };
  // A save that does not push says nothing new about the main repository: what the last push found there stays.
  const before = o.push === false ? await readJsonIfExists<SyncRecord>(join(paths.dir, STATUS)).catch(() => undefined) : undefined;
  if (before?.code) record.code = before.code;
  try {
    const known = await hostSecrets(projectId, runner);
    if (o.repoPath) await saveExternal(paths.boxDir, o.repoPath).catch(() => 0);
    if (o.inBox) {
      await ensureDataRepo(paths.dataGitDir, runner);
      record.repos = await exportRepos({ boxDir: paths.boxDir, gitDir: paths.dataGitDir, excludes: await readExcludes(paths.boxDir), known: [...known, ...await boxSecrets(paths.boxDir)], inBox: o.inBox, runner });
    }
    const result = await (o.snapshot ?? snapshot)({ boxDir: paths.boxDir, gitDir: paths.dataGitDir, known, ...(o.now ? { now: o.now } : {}) });
    Object.assign(record, result);
    // Every snapshot adds a pack; git folds them into one once there are many.
    await git(runner, paths.dataGitDir, ['gc', '--auto', '--quiet'], true);
    let repository: string | undefined;
    if (o.push !== false) {
      repository = await pushData(paths.dataGitDir, runner);
      record.pushed = true;
      if (o.repoPath) record.code = (await pushCode(paths.dataGitDir, o.repoPath, runner)) ?? undefined;
      // What went to the private main repository is what the owner's folder shows, too. A public project's checkout
      // stays at what is public.
      if (o.repoPath && record.code?.pushed) record.checkout = (await followBox(paths.dataGitDir, o.repoPath, runner)) ?? undefined;
    }
    return { ...record, ...(repository ? { repository } : {}) };
  } catch (e) {
    const err = e instanceof MinionsError ? e : new MinionsError('INTERNAL', (e as Error).message);
    record.error = { code: err.code, message: err.message };
    throw e;
  } finally {
    await atomicWrite(join(paths.dir, STATUS), JSON.stringify(record, null, 1), { mode: 0o600 }).catch(() => undefined);
    await unlock();
  }
}

export async function dataStatus(projectId: string, o: DataDeps = {}) {
  const runner = o.runner ?? run;
  const paths = projectPaths(projectId);
  const last = await readJsonIfExists<SyncRecord>(join(paths.dir, STATUS)).catch(() => undefined);
  const url = (await git(runner, paths.dataGitDir, ['remote', 'get-url', '--push', 'origin'], true)).stdout.trim();
  const repo = parseGithubUrl(url);
  let vis: Visibility | 'unknown' = 'unknown';
  if (repo) vis = await visibility(repo, runner).catch(() => 'unknown' as const);
  const local = (await git(runner, paths.dataGitDir, ['rev-parse', '--verify', '--quiet', BRANCH], true)).stdout.trim() || null;
  const remote = (await git(runner, paths.dataGitDir, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], true)).stdout.trim() || null;
  return { repository: repo ? fullName(repo) : null, visibility: vis, local, pushed: local !== null && local === remote, last: last ?? null, boxDir: paths.boxDir };
}
