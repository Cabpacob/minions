import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type Runner } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { publish, publishDiff, publishPlan, refusedWhy } from '../../src/data/publish.js';
import { ensureDataRepo } from '../../src/data/snapshot.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const SECRET = 'k9Qw3ZrT7xLmP2vB8nHs5dYc';
// A value shaped like a token, as a test fixture of a public project may hold one. Assembled so that no scanner
// takes this file for a leak.
const LOOKALIKE = `gh${'p_'}${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
// The host's own GitHub token is not a part of these tests.
const runner: Runner = (cmd, args, opts) => (cmd === 'gh' ? Promise.resolve({ code: 1, stdout: '', stderr: '' }) : run(cmd, args, opts));

let home: string, remoteDir: string, work: string, gitDir: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Box Agent', GIT_AUTHOR_EMAIL: 'agent@box.invalid', GIT_COMMITTER_NAME: 'Box Agent', GIT_COMMITTER_EMAIL: 'agent@box.invalid' };
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();
const put = (path: string, text: string | null) => {
  if (text === null) { rmSync(join(work, path)); return; }
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), text);
};
// A commit in the box's clone, saved into the data repository as the sync does.
const boxCommit = (message: string, files: Record<string, string | null>, branch = 'main') => {
  for (const [path, text] of Object.entries(files)) put(path, text);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', message);
  git(work, 'push', '-q', gitDir, `HEAD:refs/heads/code/workspace/repo/${branch}`);
  return git(work, 'rev-parse', 'HEAD');
};
const remote = () => ({ url: remoteDir, name: 'ada/app', visibility: 'public' as const });
const published = (path: string, ref = 'main') => { try { return git(remoteDir, 'show', `${ref}:${path}`); } catch { return null; } };
const plan = (o: object = {}) => publishPlan(ID, work, { runner, remote: remote(), ...o });
const go = async (paths: string[], o: object = {}) => {
  const p = await plan();
  return publish(ID, work, { runner, remote: remote(), branch: 'main', base: p.base, source: p.source, paths, message: 'Publish', ...o });
};

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'minions-publish-'));
  process.env.MINIONS_HOME = home;
  remoteDir = join(home, 'remote.git');
  work = join(home, 'work');
  gitDir = projectPaths(ID).dataGitDir;
  execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', remoteDir], { env });
  execFileSync('git', ['init', '-q', '--initial-branch=main', work], { env });
  git(work, 'config', 'user.name', 'Ada Owner');
  git(work, 'config', 'user.email', 'ada@example.invalid');
  put('README.md', '# app\n');
  put('old.txt', 'goes away\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'Start');
  git(work, 'push', '-q', remoteDir, 'HEAD:refs/heads/main');
  mkdirSync(projectPaths(ID).dir, { recursive: true });
  await ensureDataRepo(gitDir, runner);
  // The box keeps a secret; its value must never be published, wherever an agent wrote it.
  const boxRepo = join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo');
  mkdirSync(boxRepo, { recursive: true });
  writeFileSync(join(boxRepo, '.env'), `API_KEY=${SECRET}\n`);
  boxCommit('Work in the box', {
    'README.md': '# app\n\nNow with a feature.\n', 'src/app.js': 'export const answer = 42;\n', 'docs/draft.md': 'not ready\n', 'old.txt': null,
    'notes.jsonl': '{"a":1}\n', '.claude/settings.json': '{}\n', 'src/config.js': `const key = "${SECRET}";\n`, 'test/fixture.js': `const token = "${LOOKALIKE}";\n`,
  });
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('refused paths', () => {
  it('are what agents and sessions leave behind and files that hold data', () => {
    for (const p of ['.claude/settings.json', 'pkg/.claude/skills/a.md', 'MEMORY.md', 'agent/memory/MEMORY.md', 'agent/s.jsonl', 'debug.log', 'logs/run.txt', '.env', 'web/.env.local', 'user-data/cv.pdf', 'private/x', '.playwright-mcp/page.yml', 'app.sqlite', 'x.db']) {
      expect(refusedWhy(p), p).not.toBeNull();
    }
    // The exemption of an env template is from the env rule alone.
    for (const p of ['.claude/.env.example', 'private/.env.sample', 'logs/.env.template']) expect(refusedWhy(p), p).not.toBeNull();
    // Other spellings of the same names, and an entry that is itself called like a refused folder.
    for (const p of ['.ENV', 'x.JSONL', '.Claude/settings.json', 'Memory.md', 'LOGS/a.txt', '.claude', 'private', 'vendor/logs']) expect(refusedWhy(p), p).not.toBeNull();
    // A line break in a name hides the name from a rule; such names are not published at all.
    for (const p of ['private/a\nb.txt', 'd\n/.env', 'ok\tname.md', 'bad\ufffdname.md']) expect(refusedWhy(p), JSON.stringify(p)).toBe('a file name with control characters');
    for (const p of ['README.md', 'src/memory/alloc.c', '.env.example', 'web/.env.template', 'docs/logs.md', 'src/database.ts', '.minions/Dockerfile']) expect(refusedWhy(p), p).toBeNull();
  });
});

describe('the plan of a publication', () => {
  it('lists what differs from the public branch and what can never go', async () => {
    const p = await plan();
    expect(p).toMatchObject({ repository: 'ada/app', branch: 'main', branches: ['main'], base: git(remoteDir, 'rev-parse', 'main'), source: git(work, 'rev-parse', 'HEAD') });
    const by = Object.fromEntries(p.files.map((f) => [f.path, f]));
    expect(by['README.md']).toMatchObject({ status: 'changed' });
    expect(by['src/app.js']).toMatchObject({ status: 'new' });
    expect(by['old.txt']).toMatchObject({ status: 'deleted', blob: null });
    expect(by['notes.jsonl']!.kept).toBe('a session log or data file');
    expect(by['.claude/settings.json']!.kept).toBe('Claude Code state');
    expect(by['src/config.js']!.kept).toBe('it holds a secret of this project');
    expect(by['test/fixture.js']).toMatchObject({ suspect: true });
    expect(by['test/fixture.js']!.kept).toBeUndefined();
    expect(by['src/app.js']!.suspect).toBeUndefined();
  });

  it('shows the text of a change', async () => {
    const p = await plan();
    const text = await publishDiff(ID, { base: p.base, source: p.source, path: 'README.md', runner });
    expect(text).toContain('+Now with a feature.');
    expect(await publishDiff(ID, { base: p.base, source: p.source, path: 'src/app.js', runner })).toContain('+export const answer = 42;');
  });
});

describe('a publication', () => {
  it('is one commit by the owner with the chosen files and nothing else', async () => {
    const before = git(remoteDir, 'rev-parse', 'main');
    const r = await go(['README.md', 'src/app.js', 'old.txt'], { message: 'Add the feature' });
    expect(r).toMatchObject({ repository: 'ada/app', branch: 'main', published: 3, left: 5 });
    expect(git(remoteDir, 'rev-parse', 'main')).toBe(r.commit);
    expect(git(remoteDir, 'rev-parse', 'main^')).toBe(before);
    expect(git(remoteDir, 'log', '-1', '--format=%an <%ae> | %s', 'main')).toBe('Ada Owner <ada@example.invalid> | Add the feature');
    expect(git(remoteDir, 'ls-tree', '-r', '--name-only', 'main').split('\n').sort()).toEqual(['README.md', 'src/app.js']);
    expect(published('README.md')).toContain('Now with a feature.');
    // The box's own commit, with every file of it, is not in the public repository.
    expect(git(remoteDir, 'rev-list', '--count', 'main')).toBe('2');
    expect(() => git(remoteDir, 'cat-file', '-e', git(work, 'rev-parse', 'HEAD'))).toThrow();
    const log = readFileSync(join(projectPaths(ID).dir, 'publications.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(log).toMatchObject([{ repository: 'ada/app', branch: 'main', commit: r.commit, message: 'Add the feature', files: [{ path: 'README.md' }, { path: 'src/app.js' }, { path: 'old.txt', blob: null }] }]);

    const next = await plan();
    expect(next.files.map((f) => f.path).sort()).toEqual(['.claude/settings.json', 'docs/draft.md', 'notes.jsonl', 'src/config.js', 'test/fixture.js']);
  });

  it('never carries a refused path, a secret of the project or a file that was not reviewed', async () => {
    for (const path of ['notes.jsonl', '.claude/settings.json', 'src/config.js', 'nowhere.txt']) {
      await expect(go(['README.md', path]), path).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    expect(published('README.md')).toBe('# app');
    expect(git(remoteDir, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('carries a file that looks like it holds a secret only when the owner says for that file that it does not', async () => {
    await expect(go(['test/fixture.js'])).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(go(['test/fixture.js'], { notSecret: ['src/app.js'] })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await go(['test/fixture.js'], { notSecret: ['test/fixture.js'] });
    expect(published('test/fixture.js')).toContain(LOOKALIKE);
    // That does not open the door for a real secret.
    await expect(go(['src/config.js'], { notSecret: ['src/config.js'] })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('carries a file it cannot read only on the owner\'s word, and never one too large to check', async () => {
    writeFileSync(join(work, 'big.bin'), Buffer.alloc(21 * 1024 * 1024, 1));
    boxCommit('Binary files', { 'tool.bin': 'MZ\u0000\u0000binary', 'plain.txt': 'text\n' });
    const by = Object.fromEntries((await plan()).files.map((f) => [f.path, f]));
    expect(by['tool.bin']).toMatchObject({ suspect: true, binary: true });
    expect(by['plain.txt']!.suspect).toBeUndefined();
    expect(by['big.bin']!.kept).toBe('too large to check for secrets');
    await expect(go(['tool.bin'])).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(go(['big.bin'], { notSecret: ['big.bin'] })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await go(['tool.bin'], { notSecret: ['tool.bin'] });
    expect(published('tool.bin')).toContain('binary');
  });

  it('shows the change of the file that is named, whatever the name looks like to git', async () => {
    boxCommit('An odd name', { ':(icase)readme.md': 'the odd file\'s own text\n', ':/README.md': 'another one\n' });
    const p = await plan();
    expect(await publishDiff(ID, { base: p.base, source: p.source, path: ':(icase)readme.md', runner })).toContain('+the odd file\'s own text');
    expect(await publishDiff(ID, { base: p.base, source: p.source, path: ':/README.md', runner })).toContain('+another one');
    expect(await publishDiff(ID, { base: p.base, source: p.source, path: ':(icase)readme.md', runner })).not.toContain('Now with a feature');
  });

  it('refuses a message with a secret, an empty message and an empty choice', async () => {
    await expect(go(['README.md'], { message: `uses ${SECRET}` })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(go(['README.md'], { message: '  ' })).rejects.toMatchObject({ code: 'PRECONDITION' });
    await expect(go([])).rejects.toMatchObject({ code: 'PRECONDITION' });
    expect(git(remoteDir, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('publishes what was reviewed when the box has moved on, and only commits of that branch', async () => {
    const reviewed = await plan();
    boxCommit('More work', { 'README.md': '# app\n\nA later, unreviewed text.\n', 'src/late.js': 'late\n' });
    await publish(ID, work, { runner, remote: remote(), branch: 'main', base: reviewed.base, source: reviewed.source, paths: ['README.md'], message: 'Publish' });
    expect(published('README.md')).toContain('Now with a feature.');
    expect(published('README.md')).not.toContain('unreviewed');
    await expect(publish(ID, work, { runner, remote: remote(), branch: 'main', base: git(remoteDir, 'rev-parse', 'main'), source: git(remoteDir, 'rev-parse', 'main'), paths: ['src/late.js'], message: 'Publish' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(plan({ source: 'refs/heads/main' })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('stops when the public branch got commits since the review', async () => {
    const reviewed = await plan();
    const other = join(home, 'other');
    execFileSync('git', ['clone', '-q', remoteDir, other], { env });
    writeFileSync(join(other, 'CONTRIBUTING.md'), 'hello\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'A merged pull request');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    await expect(publish(ID, work, { runner, remote: remote(), branch: 'main', base: reviewed.base, source: reviewed.source, paths: ['README.md'], message: 'Publish' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(published('README.md')).toBe('# app');
    // A new review is against the new public commit and keeps what others added.
    await go(['README.md']);
    expect(published('CONTRIBUTING.md')).toBe('hello');
    expect(published('README.md')).toContain('Now with a feature.');
  });

  it('starts a branch the public repository does not have', async () => {
    git(work, 'checkout', '-q', '-b', 'feature');
    boxCommit('A feature', { 'feature.md': 'new\n' }, 'feature');
    const p = await plan({ branch: 'feature' });
    expect(p).toMatchObject({ base: null, branches: ['feature', 'main'] });
    const r = await publish(ID, work, { runner, remote: remote(), branch: 'feature', base: null, source: p.source, paths: ['feature.md', 'README.md'], message: 'Start the feature' });
    expect(git(remoteDir, 'rev-list', '--count', 'feature')).toBe('1');
    expect(git(remoteDir, 'ls-tree', '-r', '--name-only', r.commit).split('\n').sort()).toEqual(['README.md', 'feature.md']);
    await expect(plan({ branch: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('is only for a repository GitHub calls public', async () => {
    const p = await plan();
    const to = (visibility: string) => publish(ID, work, { runner, remote: { ...remote(), visibility: visibility as never }, branch: 'main', base: p.base, source: p.source, paths: ['README.md'], message: 'Publish' });
    await expect(to('private')).rejects.toMatchObject({ code: 'PRECONDITION' });
    await expect(to('unknown')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(to('missing')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(git(remoteDir, 'rev-list', '--count', 'main')).toBe('1');
  });
});
