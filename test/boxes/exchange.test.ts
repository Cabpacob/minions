import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type Runner } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { boxPull, boxPush } from '../../src/box/exchange.js';
import { followBox } from '../../src/data/sync.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
let home: string, box: string, inner: string, checkout: string;
let running: boolean;
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (repo: string, file: string, message: string) => { writeFileSync(join(repo, file), `${message}\n`); sh(repo, 'add', '.'); sh(repo, 'commit', '--quiet', '-m', message); };
// Docker stands aside: `docker exec <box> git -C <dir> ...` runs git on the box directory of this machine.
const host = (p: string) => (p.startsWith('/workspace') || p.startsWith('/tmp/') ? join(box, 'internal', p) : p);
const runner: Runner = async (cmd, args, opts) => {
  if (cmd === 'gh') return { code: 1, stdout: '', stderr: '' };
  if (cmd !== 'docker') return run(cmd, args, opts);
  if (args[0] === 'container') return running ? { code: 0, stdout: 'true img\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
  return run('git', args.slice(3).map(host), opts);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-exchange-'));
  process.env.MINIONS_HOME = home;
  box = projectPaths(ID).boxDir;
  inner = join(box, 'internal', 'workspace', 'repo');
  checkout = join(home, 'checkout');
  running = true;
  mkdirSync(join(box, 'internal', 'tmp'), { recursive: true });
  mkdirSync(checkout);
  sh(home, 'init', '--quiet', '--initial-branch=main', checkout);
  commit(checkout, 'a.txt', 'first');
  mkdirSync(dirname(inner), { recursive: true });
  sh(home, 'clone', '--quiet', checkout, inner);
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('boxPull', () => {
  it('brings the box branches into the checkout as box/<branch> and leaves its own branches alone', async () => {
    commit(inner, 'b.txt', 'made in the box');
    const before = sh(checkout, 'rev-parse', 'main');
    expect(await boxPull(ID, checkout, { runner })).toEqual({ branches: ['box/main'] });
    expect(sh(checkout, 'rev-parse', 'box/main')).toBe(sh(inner, 'rev-parse', 'main'));
    expect(sh(checkout, 'rev-parse', 'main')).toBe(before);
  });

  it('uses what the last sync saved when the box is stopped', async () => {
    commit(inner, 'b.txt', 'made in the box');
    await boxPull(ID, checkout, { runner });
    commit(inner, 'c.txt', 'after the stop');
    running = false;
    await boxPull(ID, checkout, { runner });
    expect(sh(checkout, 'log', '-1', '--format=%s', 'box/main')).toBe('made in the box');
  });
});

describe('followBox', () => {
  const gitDir = () => projectPaths(ID).dataGitDir;
  // What a save does first: the box's branches into the data repository.
  const save = () => boxPull(ID, checkout, { runner });

  it('moves the checkout forward to the box\'s branch, with its files', async () => {
    commit(inner, 'b.txt', 'made in the box');
    await save();
    expect(await followBox(gitDir(), checkout, runner)).toEqual({ branch: 'main', updated: true });
    expect(sh(checkout, 'rev-parse', 'HEAD')).toBe(sh(inner, 'rev-parse', 'main'));
    expect(sh(checkout, 'status', '--porcelain')).toBe('');
    expect(await followBox(gitDir(), checkout, runner)).toEqual({ branch: 'main', updated: false });
  });

  it('leaves a checkout with uncommitted changes, with commits of its own or on another branch alone', async () => {
    commit(inner, 'b.txt', 'made in the box');
    await save();
    const before = sh(checkout, 'rev-parse', 'HEAD');
    writeFileSync(join(checkout, 'a.txt'), 'edited by the owner\n');
    expect(await followBox(gitDir(), checkout, runner)).toEqual({ branch: 'main', updated: false, note: 'the checkout has uncommitted changes' });
    sh(checkout, 'checkout', '--quiet', '--', 'a.txt');

    commit(checkout, 'own.txt', 'made on the host');
    expect(await followBox(gitDir(), checkout, runner)).toMatchObject({ updated: false, note: 'the checkout has commits the box does not have' });
    expect(sh(checkout, 'log', '-1', '--format=%s')).toBe('made on the host');
    sh(checkout, 'reset', '--quiet', '--hard', before);

    sh(checkout, 'checkout', '--quiet', '-b', 'elsewhere');
    expect(await followBox(gitDir(), checkout, runner)).toBeNull();
    sh(checkout, 'checkout', '--quiet', '--detach');
    expect(await followBox(gitDir(), checkout, runner)).toBeNull();
    expect(sh(checkout, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('does not overwrite a file of the owner that the box\'s branch brings too', async () => {
    commit(inner, 'notes.txt', 'made in the box');
    await save();
    writeFileSync(join(checkout, 'notes.txt'), 'the owner\'s own, never committed\n');
    const r = await followBox(gitDir(), checkout, runner);
    expect(r).toMatchObject({ branch: 'main', updated: false });
    expect(r!.note).toBeTruthy();
    expect(sh(checkout, 'log', '-1', '--format=%s')).toBe('first');
  });
});

describe('boxPush', () => {
  it('sends the checkout branches into the box as host/<branch>', async () => {
    commit(checkout, 'd.txt', 'made on the host');
    expect(await boxPush(ID, checkout, { runner })).toEqual({ branches: ['host/main'] });
    expect(sh(inner, 'rev-parse', 'host/main')).toBe(sh(checkout, 'rev-parse', 'main'));
    expect(sh(inner, 'log', '-1', '--format=%s', 'main')).toBe('first');
  });

  it('needs a running box', async () => {
    running = false;
    await expect(boxPush(ID, checkout, { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});
