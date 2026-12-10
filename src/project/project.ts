// Project tools (docs/design/boxes.md, stage 3): create a project from nothing, add an existing one, list and
// remove. A project is a checkout on this machine, its main repository and its private data repository on
// GitHub, and its box.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { boxDown, boxGit, boxState, boxUp } from '../box/box.js';
import { externalStop } from '../box/external.js';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { readJsonIfExists } from '../core/fsutil.js';
import { packageRoot, projectPaths } from '../core/paths.js';
import { dataRepoOf, fullName, parseGithubUrl, sshUrl, visibility, type GithubRepo } from '../data/github.js';
import { dataRestore } from '../data/restore.js';
import { dataInit, dataSync, git, type SyncRecord } from '../data/sync.js';
import { bindProject, findByCommonDir, gitCommonDir, loadRegistry, repoRoot, saveRegistry } from '../host/registry.js';

export const TEMPLATES = ['base', 'node', 'python'] as const;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface ProjectDeps { runner?: Runner; root?: string }
export interface NewOptions extends ProjectDeps {
  name: string; parent: string; owner?: string; public?: boolean; template?: string; start?: boolean; dryRun?: boolean;
  /** Asked before the first push of a public project, with the files of its first commit. */
  approve?: (files: string[]) => Promise<boolean>;
}

async function register(dir: string): Promise<string> {
  const commonDir = await gitCommonDir(dir);
  const reg = await loadRegistry();
  const id = findByCommonDir(reg, commonDir)?.[0] ?? randomUUID();
  await saveRegistry(bindProject(reg, id, { gitCommonDir: commonDir, repoPath: await repoRoot(dir), visibility: 'private' }));
  return id;
}

async function login(runner: Runner): Promise<string> {
  const r = await runner('gh', ['api', 'user', '--jq', '.login'], { allowFailure: true, timeoutMs: 30_000 });
  if (r.code !== 0 || !r.stdout.trim()) throw new MinionsError('AUTH_REQUIRED', 'GitHub is not reachable through `gh`.', 'Run `gh auth login`, then try again.');
  return r.stdout.trim();
}

// Wraps a step so that a failure names what is already done and how to go on.
async function step<T>(done: string[], label: string, dir: string, fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    done.push(label);
    return r;
  } catch (e) {
    const err = e instanceof MinionsError ? e : new MinionsError('INTERNAL', (e as Error).message);
    throw new MinionsError(err.code, `${err.message} (while: ${label})`, `Done so far: ${done.join('; ') || 'nothing'}. Fix the cause, then finish with \`minions project add ${dir}\`.`, { done });
  }
}

export async function projectNew(o: NewOptions) {
  const runner = o.runner ?? run;
  const template = o.template ?? 'base';
  const dir = join(o.parent, o.name);
  if (!NAME.test(o.name)) throw new MinionsError('PRECONDITION', `'${o.name}' is not a usable project name.`, 'Use letters, digits, dots, dashes and underscores.');
  if (o.owner !== undefined && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(o.owner)) throw new MinionsError('PRECONDITION', `'${o.owner}' is not a GitHub account or organization.`);
  if (!(TEMPLATES as readonly string[]).includes(template)) throw new MinionsError('PRECONDITION', `There is no template '${template}'.`, `Pick one of: ${TEMPLATES.join(', ')}.`);
  if (existsSync(dir)) throw new MinionsError('CONFLICT', `${dir} exists already.`, 'Pick another name, or add the existing folder with `minions project add`.');
  for (const key of ['user.name', 'user.email']) {
    if (!(await runner('git', ['config', '--global', key], { allowFailure: true })).stdout.trim()) {
      throw new MinionsError('PRECONDITION', `git has no ${key}.`, `Set it with \`git config --global ${key} ...\`: the first commit needs an author.`);
    }
  }
  const main: GithubRepo = { owner: o.owner ?? await login(runner), name: o.name };
  const data = dataRepoOf(main);
  // Nothing is created before both names are known to be free.
  for (const repo of [main, data]) {
    const seen = await visibility(repo, runner);
    if (seen !== 'missing') throw new MinionsError('CONFLICT', `${fullName(repo)} exists already on GitHub (${seen}).`, 'Pick another name, or add that project with `minions project add`.');
  }
  const files = ['.gitignore', '.minions/Dockerfile', 'README.md'];
  const summary = { dir, repository: fullName(main), data: fullName(data), visibility: o.public ? 'public' : 'private', template, files };
  if (o.dryRun) return { ...summary, dryRun: true, projectId: null, started: false, done: [] as string[] };
  if (o.public && !(await (o.approve ?? (async () => false))(files))) {
    throw new MinionsError('POLICY_DENIED', 'A public project needs your approval of the files of its first commit.', 'Run it again and approve, or pass --yes after reading the list.');
  }

  const done: string[] = [];
  const from = join(o.root ?? packageRoot(), 'templates', 'project', template);
  await step(done, 'the folder with its first commit', dir, async () => {
    await mkdir(join(dir, '.minions'), { recursive: true });
    await cp(join(from, 'Dockerfile'), join(dir, '.minions', 'Dockerfile'));
    await cp(join(from, 'gitignore'), join(dir, '.gitignore'));
    await writeFile(join(dir, 'README.md'), `# ${o.name}\n`);
    await runner('git', ['init', '--quiet', '--initial-branch=main', dir]);
    await runner('git', ['-C', dir, 'add', '--', ...files]);
    await runner('git', ['-C', dir, 'commit', '--quiet', '-m', `Start ${o.name}`]);
  });
  await step(done, `the ${summary.visibility} repository ${fullName(main)}`, dir, async () => {
    await runner('gh', ['repo', 'create', fullName(main), o.public ? '--public' : '--private'], { timeoutMs: 60_000 });
    await runner('git', ['-C', dir, 'remote', 'add', 'origin', sshUrl(main)]);
    await runner('git', ['-C', dir, 'push', '--quiet', '--set-upstream', 'origin', 'main'], { timeoutMs: 120_000 });
  });
  const projectId = await step(done, 'the project on this machine', dir, () => register(dir));
  await step(done, `the private data repository ${fullName(data)}`, dir, () => dataInit(projectId, dir, { runner }));
  if (o.start !== false) {
    await step(done, 'the box', dir, () => boxUp(projectId, dir, { runner }));
    await step(done, 'the first data sync', dir, () => dataSync(projectId, { runner, repoPath: dir, inBox: boxGit(projectId, runner) }));
  }
  return { ...summary, dryRun: false, projectId, started: o.start !== false, done };
}

export async function projectAdd(o: ProjectDeps & { target: string; parent: string; restore?: boolean; start?: boolean }) {
  const runner = o.runner ?? run;
  let dir = resolve(o.parent, o.target);
  let cloned = false;
  if (!existsSync(dir)) {
    const repo = parseGithubUrl(o.target) ?? parseGithubUrl(`git@github.com:${o.target}.git`);
    if (!repo) throw new MinionsError('NOT_FOUND', `${o.target} is neither a folder here nor a GitHub repository.`, 'Give a path, a GitHub URL or owner/name.');
    dir = join(o.parent, repo.name);
    if (existsSync(dir)) throw new MinionsError('CONFLICT', `${dir} exists already.`, `Add it with \`minions project add ${dir}\`.`);
    await runner('git', ['clone', '--quiet', sshUrl(repo), dir], { timeoutMs: 600_000 });
    cloned = true;
  }
  const projectId = await register(dir);
  const init = await dataInit(projectId, dir, { runner });
  const paths = projectPaths(projectId);
  // A machine that has no box yet takes the one the data repository holds.
  const empty = !(await readdir(paths.boxDir).catch(() => [] as string[])).length;
  const saved = !init.created && (await git(runner, paths.dataGitDir, ['ls-remote', '--heads', 'origin', 'main'], true)).stdout.trim() !== '';
  const restored = empty && saved && o.restore !== false ? await dataRestore(projectId, { runner, repoPath: dir }) : null;
  if (o.start !== false) await boxUp(projectId, dir, { runner });
  return { dir, projectId, cloned, data: init.repository, dataCreated: init.created, restored: restored ? { files: restored.files, secrets: restored.secrets, repos: restored.repos } : null, started: o.start !== false };
}

export async function projectList(o: ProjectDeps = {}) {
  const runner = o.runner ?? run;
  const out = [];
  for (const [projectId, e] of Object.entries((await loadRegistry()).projects)) {
    const paths = projectPaths(projectId);
    const state = await boxState(projectId, runner).catch(() => null);
    const last = await readJsonIfExists<SyncRecord>(join(paths.dir, 'minions-sync.json')).catch(() => undefined);
    // A public main repository takes nothing by itself: the last save says so, and the owner publishes by hand.
    const publish = !!last?.code && !last.code.pushed && /public/.test(last.code.note ?? '');
    out.push({ projectId, name: basename(e.repoPath), path: e.repoPath, box: state ? (state.running ? 'running' : 'stopped') : existsSync(paths.boxDir) ? 'down' : 'none', lastSync: last?.at ?? null, syncError: last?.error?.message ?? null, publish });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function projectRemove(projectId: string, o: ProjectDeps & { deleteData?: boolean } = {}) {
  const runner = o.runner ?? run;
  await boxDown(projectId, { runner }).catch(() => undefined);
  await externalStop(projectId, { runner }).catch(() => undefined);
  const reg = await loadRegistry();
  delete reg.projects[projectId];
  await saveRegistry(reg);
  if (o.deleteData) await rm(projectPaths(projectId).dir, { recursive: true, force: true });
  return { projectId, deletedData: !!o.deleteData, kept: o.deleteData ? null : projectPaths(projectId).dir };
}
