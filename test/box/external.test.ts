import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { externalCommands, externalSettings, externalStart, externalStop, externalTitle } from '../../src/box/external.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
let home: string;
let calls: string[][];
let state: { tmux: boolean; session: boolean };
const runner: Runner = async (_cmd, args) => {
  calls.push(args);
  if (args[0] === '-V') return state.tmux ? ok('tmux 3.4') : { code: 127, stdout: '', stderr: '' };
  if (args.includes('has-session')) return state.session ? ok() : { code: 1, stdout: '', stderr: '' };
  if (args.includes('list-sessions')) return state.session ? ok('external\t✳ Playwright for both browsers\n') : { code: 1, stdout: '', stderr: 'no server' };
  if (args.includes('new-session')) state.session = true;
  if (args.includes('kill-session')) state.session = false;
  return ok();
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-external-'));
  process.env.MINIONS_HOME = home;
  mkdirSync(projectPaths(ID).dir, { recursive: true });
  calls = [];
  state = { tmux: true, session: false };
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('externalSettings', () => {
  const s = externalSettings({ repoPath: '/work/app', home: '/home/ada', root: '/home/ada/.local/share/minions', configDir: '/home/ada/.claude', minions: '/m/bin/minions' }) as {
    permissions: { allow: string[]; deny: string[]; blockReadsOutsideWorkingDirectories: boolean };
    sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean; failIfUnavailable: boolean; excludedCommands: string[];
      filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[] }; network: { allowUnixSockets: string[]; allowAllUnixSockets: boolean } };
  };

  it('keeps the agent in the sandbox with only the checkout writable', () => {
    expect(s.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true });
    expect(s.sandbox.filesystem.allowWrite).toEqual(['/work/app']);
    expect(s.sandbox.filesystem.denyWrite).toEqual(['/work/app/.git/config', '/work/app/.git/hooks']);
    expect(s.sandbox.network).toMatchObject({ allowUnixSockets: [], allowAllUnixSockets: false });
    expect(s.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
  });

  it('denies git push, Docker, keys, the Claude login and the minions data root', () => {
    for (const r of ['Bash(git push *)', 'Bash(git * push *)', 'Bash(docker *)', 'Read(//home/ada/.ssh/**)', 'Read(//home/ada/.claude/.credentials.json)',
      'Read(//home/ada/.local/share/minions/**)', 'Edit(//work/app/.git/hooks/**)']) expect(s.permissions.deny, r).toContain(r);
    for (const p of ['/home/ada/.ssh', '/home/ada/.config/gh', '/home/ada/.local/share/minions']) expect(s.sandbox.filesystem.denyRead, p).toContain(p);
  });

  it('lets only the box commands out of the sandbox, by the fixed path of minions and without a prompt', () => {
    const commands = externalCommands('/m/bin/minions');
    expect(s.sandbox.excludedCommands).toEqual(commands);
    expect(s.permissions.allow).toEqual(commands.map((c) => `Bash(${c})`));
    expect(commands.every((c) => /^\/m\/bin\/minions (box|agent|data) /.test(c))).toBe(true);
    expect(commands.join(' ')).not.toMatch(/attach|restore|init|external/);
    // It may look at the owner's Chrome switch, and only the owner turns it.
    expect(commands).toContain('/m/bin/minions box browser');
    expect(commands.join('\n')).not.toMatch(/browser (on|off|token|\*)/);
  });
});

describe('externalStart', () => {
  it('starts one tmux session with the settings, a pinned minions and no project settings', async () => {
    expect(await externalStart(ID, '/work/app', { runner, cli: '/pkg/dist/cli.js' })).toEqual({ name: 'external', started: true });
    const start = calls.find((c) => c.includes('new-session'))!;
    const dir = projectPaths(ID).dir;
    expect(start[start.indexOf('-f') + 1]).toMatch(/docker\/box\/tmux\.conf$/);
    expect(start).toEqual(expect.arrayContaining(['-L', 'minions-ext-3f2b8c1e', '-s', 'external', '-c', '/work/app', 'claude', '--settings', join(dir, 'external-settings.json'), '--setting-sources', 'user']));
    expect(start.at(-1)).toContain(`${join(dir, 'bin', 'minions')} box up|down`);
    expect(start.at(-1)).toMatch(/`browser`.*`host-browser`.*only when the owner allowed it/);
    expect(readFileSync(join(dir, 'bin', 'minions'), 'utf8')).toContain("'/pkg/dist/cli.js' \"$@\"");
    expect(statSync(join(dir, 'bin', 'minions')).mode & 0o111).not.toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'external-settings.json'), 'utf8')).sandbox.enabled).toBe(true);
  });

  it('never starts a second one', async () => {
    await externalStart(ID, '/work/app', { runner, cli: '/c' });
    calls = [];
    expect(await externalStart(ID, '/work/app', { runner, cli: '/c' })).toEqual({ name: 'external', started: false });
    expect(calls.some((c) => c.includes('new-session'))).toBe(false);
    expect(await externalStop(ID, { runner })).toEqual({ name: 'external', stopped: true });
    expect(await externalStop(ID, { runner })).toEqual({ name: 'external', stopped: false });
  });

  it('says so when tmux is missing', async () => {
    state.tmux = false;
    await expect(externalStart(ID, '/work/app', { runner, cli: '/c' })).rejects.toMatchObject({ code: 'PRECONDITION' });
  });

  it('reads the title of the external agent\'s session while it runs', async () => {
    expect(await externalTitle(ID, runner)).toBeUndefined();
    state.session = true;
    expect(await externalTitle(ID, runner)).toBe('Playwright for both browsers');
  });
});
