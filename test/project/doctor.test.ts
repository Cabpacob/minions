import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { doctor } from '../../src/project/doctor.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ok = (stdout = '', stderr = ''): RunResult => ({ code: 0, stdout, stderr });
const no: RunResult = { code: 1, stdout: '', stderr: '' };
let home: string;
let missing: Set<string>;
let state: { box: boolean; visibility: string; scopes: string; login?: boolean };
const runner: Runner = async (cmd, args) => {
  if (missing.has(cmd)) throw new Error('ENOENT');
  const a = args.join(' ');
  if (cmd === 'gh' && a === 'auth status') return ok('', `  - Token scopes: ${state.scopes}\n`);
  if (cmd === 'gh' && a.startsWith('api repos/')) return ok(`${state.visibility}\n`);
  if (cmd === 'ssh') return { code: 1, stdout: '', stderr: "Hi ada! You've successfully authenticated, but GitHub does not provide shell access." };
  if (cmd === 'docker' && args[0] === 'container') return state.box ? ok('true minions-box:abc\n') : no;
  if (cmd === 'docker' && args[0] === 'exec') return state.login && args.at(-1) === '.credentials.json' ? ok() : no;
  if (cmd === 'git' && a.includes('remote get-url')) return ok('git@github.com:ada/app-data.git\n');
  return ok(`${cmd} 1.0`);
};
const byName = async (id: string | null) => Object.fromEntries((await doctor(id, { runner, now: () => new Date('2026-12-10T12:00:00Z') })).map((c) => [c.name, c]));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-doctor-'));
  process.env.MINIONS_HOME = home;
  missing = new Set();
  state = { box: true, visibility: 'private', scopes: "'gist', 'repo'" };
  mkdirSync(join(projectPaths(ID).boxDir, 'internal', 'home', '.claude'), { recursive: true });
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('doctor', () => {
  it('checks the machine: tools, gh scopes and SSH to GitHub', async () => {
    const c = await byName(null);
    expect(Object.keys(c)).toEqual(['docker', 'tmux', 'bubblewrap', 'socat', 'claude', 'gh', 'gh scopes', 'ssh to GitHub']);
    expect(Object.values(c).every((x) => x.ok)).toBe(true);
    missing.add('tmux');
    state.scopes = "'gist'";
    const bad = await byName(null);
    expect(bad.tmux).toMatchObject({ ok: false, hint: expect.stringContaining('apt install tmux') });
    expect(bad['gh scopes']).toMatchObject({ ok: false });
  });

  it('checks a project: box, private data repository, a fresh sync and the Claude login', async () => {
    writeFileSync(join(projectPaths(ID).dir, 'minions-sync.json'), JSON.stringify({ at: '2026-12-10T11:00:00Z', pushed: true }));
    // A running box is asked, since its image may move Claude Code's folder; a stopped one is looked at on disk.
    state.login = true;
    const c = await byName(ID);
    for (const n of ['box', 'data repository', 'last sync', 'Claude login in the box']) expect(c[n], n).toMatchObject({ ok: true });
    state = { ...state, box: false, visibility: 'public' };
    writeFileSync(join(projectPaths(ID).dir, 'minions-sync.json'), JSON.stringify({ at: '2026-12-01T11:00:00Z', error: { code: 'X', message: 'big file' } }));
    const bad = await byName(ID);
    expect(bad.box).toMatchObject({ ok: false, hint: expect.stringContaining('minions box up') });
    expect(bad['data repository']).toMatchObject({ ok: false, detail: 'ada/app-data is public' });
    expect(bad['last sync']).toMatchObject({ ok: false, detail: expect.stringContaining('big file') });
    expect(bad['Claude login in the box']).toMatchObject({ ok: false });
    writeFileSync(join(projectPaths(ID).boxDir, 'internal', 'home', '.claude', '.credentials.json'), '{}');
    expect((await byName(ID))['Claude login in the box']).toMatchObject({ ok: true });
    state = { ...state, box: true, login: false };
    expect((await byName(ID))['Claude login in the box']).toMatchObject({ ok: false });
  });
});
