import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { credentialStoreDir, projectPaths } from '../../src/core/paths.js';
import { dataInit, dataStatus, dataSync, pushCode, pushData } from '../../src/data/sync.js';
import type { snapshot } from '../../src/data/snapshot.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const DATA_URL = 'git@github.com:ada/app-data.git';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

let home: string;
let calls: string[][];
let state: { visibility: string; origin: string; remotes: string; push: RunResult; ghToken: string; codeRefs: boolean; localMain: boolean; remoteMain: boolean };

let unlimited: string[];
const runner: Runner = async (cmd, args, opts) => {
  calls.push([cmd, ...args]);
  if (!opts?.timeoutMs) unlimited.push([cmd, ...args].join(' '));
  const a = args.join(' ');
  if (cmd === 'gh' && args[0] === 'api') {
    return state.visibility === 'missing' ? { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }
      : state.visibility === 'down' ? { code: 1, stdout: '', stderr: 'connection refused' } : ok(`${state.visibility}\n`);
  }
  if (cmd === 'gh' && a.startsWith('repo create')) return ok();
  if (cmd === 'gh' && a === 'auth token') return ok(`${state.ghToken}\n`);
  if (a.endsWith('remote get-url origin')) return ok(`${state.origin}\n`);
  if (a.endsWith('remote get-url --push origin')) return state.remotes ? ok(`${DATA_URL}\n`) : { code: 2, stdout: '', stderr: 'no such remote' };
  if (args.at(-1) === 'remote') return ok(state.remotes);
  if (a.includes(' push ')) return state.push;
  if (a.includes('for-each-ref --count=1')) return ok(state.codeRefs ? 'abc commit refs/heads/code/workspace/repo/main\n' : '');
  if (a.includes('init --bare')) { mkdirSync(args.at(-1)!, { recursive: true }); writeFileSync(join(args.at(-1)!, 'HEAD'), 'ref: refs/heads/main\n'); return ok(); }
  if (a.includes('rev-parse') && a.includes('refs/heads/main^{commit}')) return state.localMain ? ok('abc1234def\n') : { code: 1, stdout: '', stderr: '' };
  if (a.endsWith('rev-parse --verify --quiet refs/remotes/origin/main') && !state.remoteMain) return { code: 1, stdout: '', stderr: '' };
  if (a.includes('rev-parse')) return ok('abc1234def\n');
  return ok();
};
const pushed = () => calls.some((c) => c.includes('push'));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-data-'));
  process.env.MINIONS_HOME = home;
  mkdirSync(projectPaths(ID).dir, { recursive: true });
  calls = [];
  unlimited = [];
  state = { visibility: 'private', origin: 'git@github.com:ada/app.git', remotes: 'origin\n', push: ok(), ghToken: 'gho_hostTokenValue123', codeRefs: true, localMain: true, remoteMain: true };
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('dataInit', () => {
  it('creates a missing data repository as private and points the data git dir at it', async () => {
    state.visibility = 'missing';
    state.remotes = '';
    const r = await dataInit(ID, '/repo', { runner });
    expect(r).toMatchObject({ repository: 'ada/app-data', created: true });
    expect(calls).toContainEqual(['gh', 'repo', 'create', 'ada/app-data', '--private', '--description', 'minions project data (private)']);
    expect(calls).toContainEqual(['git', '--git-dir', projectPaths(ID).dataGitDir, 'remote', 'add', 'origin', DATA_URL]);
  });

  it('continues the snapshots of a data repository that exists already', async () => {
    state.localMain = false;
    expect(await dataInit(ID, '/repo', { runner })).toMatchObject({ created: false });
    expect(calls.some((c) => c.includes('fetch'))).toBe(true);
    expect(calls).toContainEqual(['git', '--git-dir', projectPaths(ID).dataGitDir, 'update-ref', 'refs/heads/main', 'abc1234def']);
    state.localMain = true;
    calls = [];
    await dataInit(ID, '/repo', { runner });
    expect(calls.some((c) => c.includes('update-ref'))).toBe(false);
  });

  it('refuses a data repository that is public or internal and creates nothing', async () => {
    for (const v of ['public', 'internal']) {
      state.visibility = v;
      calls = [];
      await expect(dataInit(ID, '/repo', { runner })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(calls.some((c) => c[1] === 'repo' || c.includes('add') || c.includes('set-url'))).toBe(false);
    }
  });

  it('refuses a checkout without a GitHub origin', async () => {
    state.origin = 'https://gitlab.com/ada/app.git';
    await expect(dataInit(ID, '/repo', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
  });

  it('only checks with --dry-run', async () => {
    state.visibility = 'missing';
    const r = await dataInit(ID, '/repo', { runner, dryRun: true });
    expect(r).toMatchObject({ created: true, dryRun: true });
    expect(calls.some((c) => c[1] === 'repo')).toBe(false);
  });
});

describe('pushData', () => {
  it('pushes once GitHub says the push target is private', async () => {
    expect(await pushData('/data.git', runner)).toBe('ada/app-data');
    expect(calls.findIndex((c) => c[0] === 'gh')).toBeLessThan(calls.findIndex((c) => c.includes('push')));
  });

  it('gives an empty repository its snapshots first, so that they become its default branch', async () => {
    state.remoteMain = false;
    await pushData('/data.git', runner);
    const pushes = calls.filter((c) => c.includes('push')).map((c) => c.slice(c.indexOf('origin') + 1));
    expect(pushes).toEqual([['refs/heads/main:refs/heads/main'], ['refs/heads/main:refs/heads/main', '+refs/heads/code/*:refs/heads/code/*', '+refs/tags/code/*:refs/tags/code/*']]);
    state.remoteMain = true;
    calls = [];
    await pushData('/data.git', runner);
    expect(calls.filter((c) => c.includes('push'))).toHaveLength(1);
  });

  it('never pushes to a repository that is not private, or when GitHub cannot be asked', async () => {
    for (const [v, code] of [['public', 'POLICY_DENIED'], ['internal', 'POLICY_DENIED'], ['missing', 'POLICY_DENIED'], ['down', 'NETWORK_RETRYABLE']]) {
      state.visibility = v!;
      calls = [];
      await expect(pushData('/data.git', runner)).rejects.toMatchObject({ code });
      expect(pushed()).toBe(false);
    }
  });

  it('reports a rejected push as a conflict', async () => {
    state.push = { code: 1, stdout: '', stderr: '! [rejected] main -> main (fetch first)' };
    await expect(pushData('/data.git', runner)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('pushCode', () => {
  it('pushes the box branches to a private main repository, forward only', async () => {
    expect(await pushCode('/data.git', '/repo', runner)).toEqual({ repository: 'ada/app', pushed: true });
    const push = calls.find((c) => c.includes('push'))!;
    expect(push).toEqual(expect.arrayContaining(['git@github.com:ada/app.git', 'refs/heads/code/workspace/repo/*:refs/heads/*', '^refs/heads/code/workspace/repo/_stash']));
    expect(push.some((a) => a.startsWith('+'))).toBe(false);
  });

  it('pushes nothing to a public main repository, or when GitHub cannot be asked', async () => {
    for (const [v, note] of [['public', 'needs an approval'], ['internal', 'visibility is internal'], ['missing', 'visibility is missing'], ['down', 'visibility is unknown']]) {
      state.visibility = v!;
      calls = [];
      expect(await pushCode('/data.git', '/repo', runner)).toMatchObject({ pushed: false, note: expect.stringContaining(note!) });
      expect(pushed()).toBe(false);
    }
  });

  it('names a branch that GitHub has moved on', async () => {
    state.push = { code: 1, stdout: '', stderr: ' ! [rejected]        refs/heads/code/workspace/repo/main -> main (fetch first)' };
    expect(await pushCode('/data.git', '/repo', runner)).toMatchObject({ pushed: false, note: expect.stringContaining('other commits on main') });
  });

  it('has nothing to do without box branches or without a GitHub origin', async () => {
    state.codeRefs = false;
    expect(await pushCode('/data.git', '/repo', runner)).toBeNull();
    state.codeRefs = true;
    state.origin = 'https://gitlab.com/ada/app.git';
    expect(await pushCode('/data.git', '/repo', runner)).toBeNull();
    expect(pushed()).toBe(false);
  });
});

describe('dataSync', () => {
  const result = { commit: 'abc1234', changed: true, files: 3, read: 3, masked: 1, excluded: 1, secretFiles: 1, unreadable: 0, exact: 0, searched: false, leftOut: { '**/node_modules/**': { count: 1, paths: ['internal/workspace/app/node_modules/'] } } };

  it('passes the host secrets to the snapshot, pushes and records the result', async () => {
    const paths = projectPaths(ID);
    mkdirSync(join(paths.secretsDir, 'env'), { recursive: true });
    writeFileSync(join(paths.secretsDir, 'env', 'API_KEY'), 'provisioned-secret-1\n');
    mkdirSync(join(credentialStoreDir(), ID), { recursive: true });
    writeFileSync(join(credentialStoreDir(), ID, 'telegram-bot-token'), 'stored-token-value-2\n');
    let known: readonly string[] = [];
    const snap = (async (o) => { known = o.known ?? []; return result; }) as typeof snapshot;
    const r = await dataSync(ID, { runner, snapshot: snap });
    expect([...known].sort()).toEqual(['gho_hostTokenValue123', 'provisioned-secret-1', 'stored-token-value-2']);
    expect(r).toMatchObject({ ...result, pushed: true, repository: 'ada/app-data' });
    expect(calls.some((c) => c.includes('gc') && c.includes('--auto'))).toBe(true);
    // Nothing that talks to the network or to git may wait for ever.
    expect(unlimited).toEqual([]);
    expect(JSON.parse(readFileSync(join(paths.dir, 'minions-sync.json'), 'utf8'))).toMatchObject({ commit: 'abc1234', pushed: true });
  });

  it('records a failure and frees the lock', async () => {
    const snap = (async () => { throw Object.assign(new Error('boom'), { code: 'X' }); }) as typeof snapshot;
    await expect(dataSync(ID, { runner, snapshot: snap })).rejects.toThrow('boom');
    expect(JSON.parse(readFileSync(join(projectPaths(ID).dir, 'minions-sync.json'), 'utf8')).error).toMatchObject({ code: 'INTERNAL', message: 'boom' });
    await expect(dataSync(ID, { runner, snapshot: (async () => result) as typeof snapshot })).resolves.toMatchObject({ pushed: true });
  });

  it('refuses while another sync of the project runs', async () => {
    writeFileSync(join(projectPaths(ID).dir, 'minions-sync.lock'), String(process.pid));
    await expect(dataSync(ID, { runner, snapshot: (async () => result) as typeof snapshot })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('keeps what the last push learned about the main repository when a later save does not push', async () => {
    state.visibility = 'public';
    const snap = (async () => result) as typeof snapshot;
    // The data repository is asked first and must be private; the main one is public.
    const answers = ['private', 'public'];
    const asking: Runner = async (cmd, args, opts) => (cmd === 'gh' && args[0] === 'api' ? ok(`${answers.shift() ?? 'public'}\n`) : runner(cmd, args, opts));
    const pushed = await dataSync(ID, { runner: asking, snapshot: snap, repoPath: '/repo' });
    expect(pushed.code).toMatchObject({ pushed: false, note: expect.stringContaining('public') });
    const quiet = await dataSync(ID, { runner: asking, snapshot: snap, repoPath: '/repo', push: false });
    expect(quiet.pushed).toBeUndefined();
    expect(JSON.parse(readFileSync(join(projectPaths(ID).dir, 'minions-sync.json'), 'utf8')).code).toMatchObject({ pushed: false, note: expect.stringContaining('public') });
  });

  it('takes over the lock of a sync that died', async () => {
    writeFileSync(join(projectPaths(ID).dir, 'minions-sync.lock'), '999999999');
    await expect(dataSync(ID, { runner, push: false, snapshot: (async () => result) as typeof snapshot })).resolves.toMatchObject({ changed: true });
    expect(pushed()).toBe(false);
  });
});

describe('dataStatus', () => {
  it('reports the repository, its visibility and whether the snapshot is pushed', async () => {
    const s = await dataStatus(ID, { runner });
    expect(s).toMatchObject({ repository: 'ada/app-data', visibility: 'private', local: 'abc1234def', pushed: true, last: null });
  });
});
