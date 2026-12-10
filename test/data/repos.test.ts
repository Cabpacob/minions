import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type Runner } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { containerPath, onlyMasksDiffer, slugOf, type BoxGit } from '../../src/data/repos.js';
import { dataRestore } from '../../src/data/restore.js';
import { dataSync } from '../../src/data/sync.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const tok = (...parts: string[]) => parts.join('');
const FIXTURE = tok('gh', 'p_', 'A1b2C3d4'.repeat(5));
const SECRET = tok('real-', 'project-', 'secret-0042');
const CODE = 'refs/heads/code/workspace/repo';

let home: string, box: string, gitDir: string, repo: string;
let boxArgs: string[][];
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const data = (...args: string[]) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (rel: string, text: string) => { mkdirSync(dirname(join(box, rel)), { recursive: true }); writeFileSync(join(box, rel), text); };
// Stands in for `docker exec <box> git -C <dir>`: the same paths, mapped to the box directory on this machine.
const host = (p: string) => (p.startsWith('/workspace') ? join(box, 'internal', p) : p.startsWith('/tmp/') ? join(box, 'internal', p) : p);
const inBox: BoxGit = (dir, args) => { boxArgs.push(args); return run('git', ['-C', host(dir), ...args.map(host)], { allowFailure: true }); };
const gh: Runner = async (cmd, args, opts) => (cmd === 'gh' ? { code: 1, stdout: '', stderr: '' } : run(cmd, args, opts));
const sync = () => dataSync(ID, { push: false, inBox, runner: gh });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-repos-'));
  process.env.MINIONS_HOME = home;
  // `git init` of the restore then starts on `main`, the very branch that comes back.
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'init.defaultBranch', GIT_CONFIG_VALUE_0: 'main' });
  box = projectPaths(ID).boxDir;
  gitDir = projectPaths(ID).dataGitDir;
  repo = join(box, 'internal', 'workspace', 'repo');
  boxArgs = [];
  mkdirSync(join(box, 'internal', 'tmp'), { recursive: true });
  put('internal/workspace/repo/src/main.ts', 'export const a = 1;\n');
  put('internal/workspace/repo/test/fixture.txt', `token: ${FIXTURE}\n`);
  sh(dirname(repo), 'init', '--quiet', '--initial-branch=main', repo);
  sh(repo, 'add', '.');
  sh(repo, 'commit', '--quiet', '-m', 'first');
  sh(repo, 'remote', 'add', 'origin', 'https://x-access-token:url-credential@github.com/ada/app.git');
  sh(repo, 'tag', 'v1');
  sh(repo, 'checkout', '--quiet', '-b', 'feature');
  put('internal/workspace/repo/src/feature.ts', 'export const f = 1;\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '--quiet', '-m', 'feature work');
  sh(repo, 'checkout', '--quiet', 'main');
});
afterEach(() => {
  for (const k of ['MINIONS_HOME', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k];
  rmSync(home, { recursive: true, force: true });
});

describe('paths', () => {
  it('maps box directories to container paths and to ref names', () => {
    expect(containerPath('internal/workspace/repo')).toBe('/workspace/repo');
    expect(containerPath('internal/home/.local/x')).toBe('/home/agent/.local/x');
    expect(containerPath('external/claude')).toBeNull();
    expect(slugOf('internal/home/.local/share/my repo')).toBe('home/_local/share/my_repo');
  });

  it('tells a masked copy from an edited file', () => {
    const original = Buffer.from(`token: ${FIXTURE}\n`);
    expect(onlyMasksDiffer(original, Buffer.from(`token: [REDACTED${'*'.repeat(FIXTURE.length - 10)}]\n`))).toBe(true);
    expect(onlyMasksDiffer(original, Buffer.from(`token: ${FIXTURE.replace('A1', 'ZZ')}\n`))).toBe(false);
    expect(onlyMasksDiffer(original, original)).toBe(false);
  });
});

describe('repositories of the box', () => {
  it('saves branches and tags as code refs and names the repository in the manifest, without URL credentials', async () => {
    const r = await sync();
    expect(r.repos).toEqual({ repos: 1, updated: ['internal/workspace/repo'], held: [] });
    expect(data('rev-parse', `${CODE}/main`)).toBe(sh(repo, 'rev-parse', 'main'));
    expect(data('rev-parse', `${CODE}/feature`)).toBe(sh(repo, 'rev-parse', 'feature'));
    expect(data('rev-parse', 'refs/tags/code/workspace/repo/v1')).toBe(sh(repo, 'rev-parse', 'v1'));
    const manifest = JSON.parse(readFileSync(join(box, 'repos.json'), 'utf8'));
    expect(manifest).toEqual([{ path: 'internal/workspace/repo', slug: 'workspace/repo', head: 'refs/heads/main', remotes: { origin: 'https://github.com/ada/app.git' } }]);
    expect(data('show', 'main:repos.json')).toContain('"workspace/repo"');
  });

  it('sends only new commits the next time', async () => {
    await sync();
    put('internal/workspace/repo/src/main.ts', 'export const a = 2;\n');
    sh(repo, 'commit', '--quiet', '-am', 'second');
    boxArgs = [];
    expect((await sync()).repos?.updated).toEqual(['internal/workspace/repo']);
    expect(boxArgs.find((a) => a[0] === 'bundle')).toContain('--not');
    expect(data('rev-parse', `${CODE}/main`)).toBe(sh(repo, 'rev-parse', 'main'));
    boxArgs = [];
    expect((await sync()).repos?.updated).toEqual([]);
  });

  it('holds back a repository whose new commit holds a known secret value, and still takes the snapshot', async () => {
    await sync();
    const before = data('rev-parse', `${CODE}/main`);
    put('internal/workspace/app.env/.env', `API_TOKEN=${SECRET}\n`);
    put('internal/workspace/repo/src/leak.ts', `const t = "${SECRET}";\n`);
    sh(repo, 'add', '.');
    sh(repo, 'commit', '--quiet', '-m', 'oops');
    const r = await sync();
    expect(r.repos?.held).toEqual([{ path: 'internal/workspace/repo', reason: expect.stringContaining('src/leak.ts') }]);
    expect(data('rev-parse', `${CODE}/main`)).toBe(before);
    expect(data('for-each-ref', 'refs/minions/')).toBe('');
    expect(r.changed).toBe(true);
    expect(data('show', 'main:internal/workspace/repo/src/leak.ts')).not.toContain(SECRET);
  });

  it('comes back from a restore with its commits, its branch, uncommitted work and unmasked fixtures', async () => {
    put('internal/workspace/repo/src/main.ts', 'export const a = 3; // not committed\n');
    put('internal/workspace/repo/notes.txt', 'untracked\n');
    await sync();
    expect(data('show', 'main:internal/workspace/repo/test/fixture.txt')).not.toContain(FIXTURE);
    const shas = { main: sh(repo, 'rev-parse', 'main'), feature: sh(repo, 'rev-parse', 'feature') };
    renameSync(box, `${box}.old`);
    const r = await dataRestore(ID, { runner: gh });
    expect(r.repos).toEqual(['internal/workspace/repo']);
    expect({ main: sh(repo, 'rev-parse', 'main'), feature: sh(repo, 'rev-parse', 'feature') }).toEqual(shas);
    expect(sh(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    expect(sh(repo, 'rev-parse', 'v1')).toBe(shas.main);
    expect(sh(repo, 'status', '--porcelain').split('\n').map((l) => l.trim())).toEqual(['M src/main.ts', '?? notes.txt']);
    expect(readFileSync(join(repo, 'test', 'fixture.txt'), 'utf8')).toBe(`token: ${FIXTURE}\n`);
    expect(sh(repo, 'remote', 'get-url', 'origin')).toBe('https://github.com/ada/app.git');
  });
});
