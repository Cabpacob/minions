import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentList, agentNew, agentRemove, agentStart, agentStop } from '../../src/box/agents.js';
import { saveTeamToken, teamAttachArgs, teamDisable, teamEnable, teamOn, teamPull } from '../../src/box/team.js';
import type { Runner } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
// The id the team's runtime gives the project inside the box.
const INNER = '9a8b7c6d-1111-4222-8333-444455556666';
const TOKEN = `sk-ant-oat01-${'x'.repeat(60)}`;
const ROOT = `/home/agent/.local/share/minions/projects/${INNER}/host`;

let home: string, boxHome: string;
let scripts: { script: string; input?: string }[], tmuxCalls: string[][];
let state: { box: boolean; coordinator: boolean };
const runner: Runner = async (cmd, args, opts) => {
  if (cmd !== 'docker') return { code: 0, stdout: '', stderr: '' };
  if (args[0] === 'container') return state.box ? { code: 0, stdout: 'true img\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
  const at = args.indexOf('sh');
  if (at > 0 && args[at + 1] === '-c') {
    const script = args[at + 2]!;
    scripts.push({ script, ...(opts?.input === undefined ? {} : { input: opts.input }) });
    if (script.startsWith('minions init')) {
      mkdirSync(join(boxHome, '.local', 'share', 'minions'), { recursive: true });
      writeFileSync(join(boxHome, '.local', 'share', 'minions', 'registry.json'), JSON.stringify({ version: 1, projects: { [INNER]: { repoPath: '/workspace/repo' } } }));
    }
    if (script.includes('--start-detached')) state.coordinator = true;
    if (script.startsWith('minions down')) state.coordinator = false;
    return { code: 0, stdout: '{}', stderr: '' };
  }
  if (args.includes('tmux')) {
    tmuxCalls.push(args.slice(args.indexOf('tmux')));
    if (args.includes('has-session')) return { code: args.includes('coordinator') && state.coordinator ? 0 : 1, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  }
  return { code: 0, stdout: '', stderr: '' };
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-team-'));
  process.env.MINIONS_HOME = home;
  boxHome = join(projectPaths(ID).boxDir, 'internal', 'home');
  mkdirSync(boxHome, { recursive: true });
  writeFileSync(join(boxHome, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { '/workspace/repo': { hasTrustDialogAccepted: true, lastCost: 1 } } }));
  scripts = [];
  tmuxCalls = [];
  state = { box: true, coordinator: false };
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('the workers\' token', () => {
  it('is kept on the host for the owner only, and only when it is a token', async () => {
    await expect(saveTeamToken(ID, 'hello')).rejects.toMatchObject({ code: 'PRECONDITION' });
    await saveTeamToken(ID, ` ${TOKEN}\n`);
    const file = join(projectPaths(ID).secretsDir, 'claude-headless-token');
    expect(readFileSync(file, 'utf8')).toBe(`${TOKEN}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('the team', () => {
  it('cannot be set up without a token for its workers, or without a running box', async () => {
    await expect(teamEnable(ID, { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    await saveTeamToken(ID, TOKEN);
    state.box = false;
    await expect(teamEnable(ID, { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    expect(scripts).toEqual([]);
    expect(await teamOn(ID)).toBe(false);
  });

  it('is set up inside the box once, gets the token on standard input and starts its coordinator', async () => {
    await saveTeamToken(ID, TOKEN);
    expect(await teamEnable(ID, { runner })).toEqual({ on: true, first: true, coordinator: `${ROOT}/workspace/repo` });
    expect(scripts.map((s) => s.script.split(' ').slice(0, 3).join(' '))).toEqual([
      'minions init --mode', 'minions settings set', 'minions auth set', 'minions start --no-attach', `"${ROOT}/bin/minions" coordinator sync`,
    ]);
    expect(scripts[0]!.script).toContain('--private');
    expect(scripts[1]!.script).toContain('coordinator.sandbox false');
    expect(scripts[1]!.script).toContain('models.coordinator sonnet');
    expect(scripts[2]).toEqual({ script: 'minions auth set login --headless-token --stdin --yes --json', input: `${TOKEN}\n` });
    expect(JSON.stringify(scripts.map((s) => s.script))).not.toContain(TOKEN);
    // Claude Code is not asked about the team's own folders; what it knew before stays.
    const projects = (JSON.parse(readFileSync(join(boxHome, '.claude.json'), 'utf8')) as { projects: Record<string, Record<string, unknown>> }).projects;
    for (const dir of [`${ROOT}/workspace/repo`, `${ROOT}/workspace`, `${ROOT}/state`]) expect(projects[dir], dir).toEqual({ hasTrustDialogAccepted: true });
    expect(projects['/workspace/repo']).toEqual({ hasTrustDialogAccepted: true, lastCost: 1 });
    expect(await teamOn(ID)).toBe(true);

    scripts = [];
    expect(await teamEnable(ID, { runner })).toMatchObject({ first: false });
    expect(scripts.map((s) => s.script.split(' ')[1])).toEqual(['auth', 'start', 'coordinator']);
  });

  it('stands in the list of agents as the coordinator and the log of its workers', async () => {
    expect(await agentList(ID, { runner })).toEqual([]);
    await saveTeamToken(ID, TOKEN);
    await teamEnable(ID, { runner });
    await agentNew(ID, undefined, { runner });
    expect((await agentList(ID, { runner })).map((a) => `${a.name} ${a.running}${a.team ? ' team' : ''}`)).toEqual(['coordinator true team', 'workers true team', 'agent-1 false']);
    expect(tmuxCalls.some((c) => c.join(' ') === 'tmux -L minions-9a8b7c6d has-session -t coordinator')).toBe(true);

    expect(await teamAttachArgs(ID, 'coordinator', 'xterm')).toEqual(['exec', '-it', '-e', 'TERM=xterm', 'minions-box-3f2b8c1e', 'tmux', '-L', 'minions-9a8b7c6d', '-u', 'attach', '-t', '=coordinator']);
    expect((await teamAttachArgs(ID, 'workers', 'xterm')).slice(5)).toEqual(['tail', '-n', '200', '-F', `${ROOT}/state/logs/dispatcher.log`]);
  });

  it('stops and starts with its coordinator, and its names are not for other agents', async () => {
    await saveTeamToken(ID, TOKEN);
    await teamEnable(ID, { runner });
    expect(await agentStop(ID, 'coordinator', { runner })).toEqual({ name: 'coordinator', stopped: true });
    expect(scripts.at(-1)!.script).toBe('minions down --json');
    expect((await agentList(ID, { runner }))[0]).toMatchObject({ name: 'coordinator', running: false });
    scripts = [];
    expect(await agentStart(ID, 'coordinator', { runner })).toMatchObject({ name: 'coordinator', started: true });
    expect(scripts.map((s) => s.script.split(' ')[1])).toEqual(['start', 'coordinator']);
    expect(await agentStart(ID, 'coordinator', { runner })).toMatchObject({ started: false });

    await expect(agentNew(ID, 'coordinator', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    await expect(agentNew(ID, 'workers', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    await expect(agentRemove(ID, 'coordinator', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
  });

  it('has its landed work brought into the project\'s clone only while it is on', async () => {
    expect(await teamPull(ID, { runner })).toBe(false);
    expect(scripts).toEqual([]);
    await saveTeamToken(ID, TOKEN);
    await teamEnable(ID, { runner });
    expect(await teamPull(ID, { runner })).toBe(true);
    expect(scripts.at(-1)!.script).toBe('minions pull --json');

    expect(await teamDisable(ID, { runner })).toEqual({ on: false, stopped: true });
    expect(await teamOn(ID)).toBe(false);
    expect(existsSync(join(projectPaths(ID).secretsDir, 'claude-headless-token'))).toBe(true);
    await expect(agentStart(ID, 'coordinator', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    expect((await agentList(ID, { runner })).map((a) => a.name)).toEqual([]);
  });
});
