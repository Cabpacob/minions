import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { externalCommands, externalGuide, externalMinions, externalSettings, externalStart, externalStop, projectGuide } from '../../src/box/external.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
let home: string;
let calls: string[][];
let state: { tmux: boolean; session: boolean };
const runner: Runner = async (_cmd, args) => {
  calls.push(args);
  if (args[0] === '-V') return state.tmux ? ok('tmux 3.4') : { code: 127, stdout: '', stderr: '' };
  if (args.includes('has-session')) return state.session ? ok() : { code: 1, stdout: '', stderr: '' };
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
    // It cannot look into the box: a message to an internal agent and that agent's answer are its way in.
    for (const c of ['agent send *', 'agent read *', 'agent guide']) expect(commands).toContain(`/m/bin/minions ${c}`);
    // It may look at the owner's Chrome switch, and only the owner turns it.
    expect(commands).toContain('/m/bin/minions box browser');
    expect(commands.join('\n')).not.toMatch(/browser (on|off|token|\*)/);
  });
});

describe('externalGuide', () => {
  const minions = '/m/bin/minions';
  const guide = () => externalGuide({ minions, repoPath: '/work/app' });

  it('says what every command does that the agent may run, by the path that leaves its sandbox', async () => {
    const text = await guide();
    for (const c of externalCommands(minions)) expect(text, c).toContain(`\`${c.replace(/ \*$/, '')}`);
    expect(text).not.toMatch(/\{\{/);
    // What only the owner may run is named without that path: typed by the agent it would not leave the sandbox.
    for (const c of ['box browser on', 'box team on', 'box publish']) {
      expect(text, c).toContain(`\`minions ${c}\``);
      expect(text, c).not.toContain(`${minions} ${c}`);
    }
  });

  it('says where things are, for this project', async () => {
    expect(await guide()).toMatch(/checkout of the project: `\/work\/app`[\s\S]*clone of the repository of its own, at `\/workspace\/repo`/);
    expect(await externalGuide({ minions, repoPath: '/work/app', clone: '/app' })).toContain('of its own, at `/app`');
    // The path the project gave its clone is read from the checkout.
    mkdirSync(join(home, 'repo', '.minions'), { recursive: true });
    writeFileSync(join(home, 'repo', '.minions', 'box.json'), '{ "repo": "/proj" }');
    const mine = await projectGuide(ID, join(home, 'repo'));
    expect(mine).toContain('of its own, at `/proj`');
    expect(mine).toContain(`\`${externalMinions(ID)} agent send <name> '<message>'\``);
    // A box.json that cannot be read does not keep the agent from starting.
    writeFileSync(join(home, 'repo', '.minions', 'box.json'), '{ nope');
    expect(await projectGuide(ID, join(home, 'repo'))).toContain('of its own, at `/workspace/repo`');
  });

  it('covers what the agent was found not to know', async () => {
    const text = (await guide()).replace(/\s+/g, ' ');
    // How a commit reaches GitHub, how work reaches the box, how to read an answer, and why --help does not work.
    for (const said of [
      'Your commits reach GitHub only through the box.',
      'Commit here, then `box push`. Ask an internal agent to take your branch in',
      'Do not ask it to push: nobody pushes from inside the box either.',
      '`box pull` shows the result: `box/main` must have your commit.',
      '`Box branches pushed to <owner>/<repository>` is the push.',
      'Hand it to an internal agent with `agent send` and read the result with `agent read`.',
      '`--help` is not among the commands',
      // Found with Claude Code 2.1.358 under these settings: a backtick or `$(…)` keeps a call in the sandbox, also in quotes.
      'no backtick or `$(…)` anywhere in it, not even inside quotes',
      'Name files and commands in it without backticks',
      'The second works only when the owner allowed it for this project',
    ]) expect(text, said).toContain(said);
  });
});

describe('externalStart', () => {
  it('starts one tmux session with the settings, the guide, a pinned minions and no project settings', async () => {
    expect(await externalStart(ID, '/work/app', { runner, cli: '/pkg/dist/cli.js' })).toEqual({ name: 'external', started: true });
    const start = calls.find((c) => c.includes('new-session'))!;
    const dir = projectPaths(ID).dir;
    expect(start[start.indexOf('-f') + 1]).toMatch(/docker\/box\/tmux\.conf$/);
    expect(start).toEqual(expect.arrayContaining(['-L', 'minions-ext-3f2b8c1e', '-s', 'external', '-c', '/work/app']));
    // A shell hands the guide over: it is longer than a tmux command may be.
    expect(start.slice(-6)).toEqual(['sh', '-c', 'exec claude --settings "$1" --setting-sources user --append-system-prompt "$(cat "$2")"', 'minions-external',
      join(dir, 'external-settings.json'), join(dir, 'external-guide.md')]);
    expect(start.join(' ').length).toBeLessThan(2000);
    expect(readFileSync(join(dir, 'external-guide.md'), 'utf8')).toBe(await projectGuide(ID, '/work/app'));
    expect(statSync(join(dir, 'external-guide.md')).mode & 0o077).toBe(0);
    const minions = readFileSync(join(dir, 'bin', 'minions'), 'utf8');
    expect(minions).toContain(`MINIONS_EXTERNAL_AGENT=1 exec '${process.execPath}' '/pkg/dist/cli.js' "$@"`);
    // Inside the sandbox the data root is hidden: the script then says how to type the call.
    expect(minions).toContain(`if [ ! -r '${join(dir, 'external-settings.json')}' ]; then`);
    expect(minions).toMatch(/this call ran inside your sandbox[^\n]*agent guide[^\n]*>&2\n  exit 126/);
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
});
