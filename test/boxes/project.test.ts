import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type Runner } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { loadRegistry } from '../../src/host/registry.js';
import { projectAdd, projectList, projectNew, projectRemove } from '../../src/project/project.js';

let tmp: string, parent: string;
let calls: string[][];
let github: Record<string, string>;
// GitHub and Docker stand aside: `gh`, pushes, clones and `docker` are answered here, every other git call is real.
const runner: Runner = async (cmd, args, opts) => {
  calls.push([cmd, ...args]);
  const a = args.join(' ');
  if (cmd === 'gh') {
    if (a.startsWith('api user')) return { code: 0, stdout: 'ada\n', stderr: '' };
    if (a.startsWith('api repos/')) { const v = github[args[1]!.slice(6)]; return v ? { code: 0, stdout: `${v}\n`, stderr: '' } : { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }; }
    if (a.startsWith('repo create')) { github[args[2]!] = args.includes('--public') ? 'public' : 'private'; return { code: 0, stdout: '', stderr: '' }; }
    return { code: 1, stdout: '', stderr: '' };
  }
  if (cmd === 'docker') return { code: 1, stdout: '', stderr: '' };
  if (cmd === 'git' && (args.includes('push') || args.includes('ls-remote'))) return { code: 0, stdout: '', stderr: '' };
  if (cmd === 'git' && args[0] === 'config' && args[1] === '--global') return { code: 0, stdout: 'Ada\n', stderr: '' };
  if (cmd === 'git' && args.includes('commit')) return run(cmd, ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], opts);
  return run(cmd, args, opts);
};
const created = () => calls.filter((c) => c[0] === 'gh' && c[1] === 'repo').map((c) => c.slice(3).join(' '));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'minions-project-'));
  process.env.MINIONS_HOME = join(tmp, 'home');
  parent = join(tmp, 'work');
  mkdirSync(parent);
  calls = [];
  github = {};
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(tmp, { recursive: true, force: true }); });

describe('projectNew', () => {
  it('creates the folder with its first commit, both repositories and the project on this machine', async () => {
    const r = await projectNew({ name: 'app', parent, template: 'python', start: false, runner });
    expect(r).toMatchObject({ repository: 'ada/app', data: 'ada/app-data', visibility: 'private', dryRun: false });
    expect(readFileSync(join(parent, 'app', '.minions', 'Dockerfile'), 'utf8')).toContain('python3');
    expect(readFileSync(join(parent, 'app', '.gitignore'), 'utf8')).toContain('.venv/');
    expect(execFileSync('git', ['-C', join(parent, 'app'), 'log', '--format=%s'], { encoding: 'utf8' }).trim()).toBe('Start app');
    expect(created()).toEqual(['ada/app --private', 'ada/app-data --private --description minions project data (private)']);
    expect(github).toEqual({ 'ada/app': 'private', 'ada/app-data': 'private' });
    expect(Object.keys((await loadRegistry()).projects)).toEqual([r.projectId]);
    expect(existsSync(projectPaths(r.projectId!).boxDir)).toBe(true);
  });

  it('creates nothing when a name is taken on GitHub, the folder exists or it is a dry run', async () => {
    github['ada/app-data'] = 'private';
    await expect(projectNew({ name: 'app', parent, start: false, runner })).rejects.toMatchObject({ code: 'CONFLICT' });
    github = { 'ada/app': 'public' };
    await expect(projectNew({ name: 'app', parent, start: false, runner })).rejects.toMatchObject({ code: 'CONFLICT' });
    github = {};
    expect(await projectNew({ name: 'app', parent, start: false, dryRun: true, runner })).toMatchObject({ dryRun: true, projectId: null });
    expect(existsSync(join(parent, 'app'))).toBe(false);
    expect(created()).toEqual([]);
    mkdirSync(join(parent, 'app'));
    await expect(projectNew({ name: 'app', parent, start: false, runner })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(projectNew({ name: 'bad name', parent, start: false, runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
  });

  it('takes only an account or organization as the owner', async () => {
    for (const owner of ['--help', '-x', 'a/b', 'a b', '']) {
      await expect(projectNew({ name: 'app', parent, owner, start: false, runner }), owner).rejects.toMatchObject({ code: 'PRECONDITION' });
    }
  });

  it('makes a public repository only with an approval of its first files', async () => {
    await expect(projectNew({ name: 'open', parent, public: true, start: false, runner })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(created()).toEqual([]);
    expect(existsSync(join(parent, 'open'))).toBe(false);
    let shown: string[] = [];
    const r = await projectNew({ name: 'open', parent, public: true, start: false, runner, approve: async (files) => { shown = files; return true; } });
    expect(shown).toEqual(['.gitignore', '.minions/Dockerfile', 'README.md']);
    expect(github).toEqual({ 'ada/open': 'public', 'ada/open-data': 'private' });
    expect(r.visibility).toBe('public');
  });

  it('says what is done and how to finish when a step fails half way', async () => {
    const failing: Runner = (cmd, args, opts) => (cmd === 'git' && args.includes('push') ? Promise.reject(new Error('network down')) : runner(cmd, args, opts));
    await expect(projectNew({ name: 'app', parent, start: false, runner: failing })).rejects.toMatchObject({
      message: expect.stringContaining('network down'), hint: expect.stringContaining('minions project add'), details: { done: ['the folder with its first commit'] },
    });
  });
});

describe('projectAdd, projectList, projectRemove', () => {
  const makeRepo = () => {
    const dir = join(parent, 'old');
    mkdirSync(dir);
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', dir]);
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '--quiet', '-m', 'first']);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:ada/old.git']);
    return dir;
  };

  it('adds an existing folder, creates its data repository and lists it', async () => {
    const dir = makeRepo();
    const r = await projectAdd({ target: 'old', parent, start: false, runner });
    expect(r).toMatchObject({ dir, cloned: false, data: 'ada/old-data', dataCreated: true, restored: null });
    expect(github['ada/old-data']).toBe('private');
    expect(await projectAdd({ target: dir, parent, start: false, runner })).toMatchObject({ projectId: r.projectId, dataCreated: false });
    expect((await projectList({ runner })).map((p) => `${p.name} ${p.box}`)).toEqual(['old down']);
  });

  it('refuses what is neither a folder nor a GitHub repository, and a data repository that is public', async () => {
    await expect(projectAdd({ target: 'not a repo!', parent, start: false, runner })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    makeRepo();
    github['ada/old-data'] = 'public';
    await expect(projectAdd({ target: 'old', parent, start: false, runner })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('forgets a project and keeps its box unless told to delete it', async () => {
    makeRepo();
    const r = await projectAdd({ target: 'old', parent, start: false, runner });
    expect(await projectRemove(r.projectId, { runner })).toMatchObject({ deletedData: false });
    expect(await projectList({ runner })).toEqual([]);
    expect(existsSync(projectPaths(r.projectId).boxDir)).toBe(true);
    const again = await projectAdd({ target: 'old', parent, start: false, runner });
    await projectRemove(again.projectId, { runner, deleteData: true });
    expect(existsSync(projectPaths(again.projectId).dir)).toBe(false);
    expect(existsSync(join(parent, 'old', 'a.txt'))).toBe(true);
  });
});
