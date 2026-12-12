import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { agentList, agentNew, agentRemove, agentRename, agentStart, agentStop, attachArgs, claudeTitle, playwrightEnabled, setPlaywright } from '../../src/box/agents.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
let home: string;
let calls: string[][];
let state: { box: boolean; sessions: Set<string>; config?: string; claude?: string; mcp?: string; titles?: Record<string, string> };
const runner: Runner = async (_cmd, args) => {
  calls.push(args);
  if (args[0] === 'container') return state.box ? ok(`true img ${state.config ?? ''}\n`) : { code: 1, stdout: '', stderr: '' };
  // Claude Code's folder inside the box; an image may move it.
  if (args[2] === 'cat') return ok(state.mcp ?? '');
  if (args[2] === 'sh') return existsSync(join(state.claude ?? join(projectPaths(ID).boxDir, 'internal', 'home', '.claude'), args.at(-1)!)) ? ok() : { code: 1, stdout: '', stderr: '' };
  if (args.includes('list-sessions')) return state.sessions.size ? ok([...state.sessions].map((n) => (state.titles?.[n] ? `${n}\t${state.titles[n]}` : n)).join('\n')) : { code: 1, stdout: '', stderr: 'no server' };
  if (args.includes('new-session')) state.sessions.add(args[args.indexOf('-s') + 1]!);
  if (args.includes('kill-session')) state.sessions.delete(args.at(-1)!.slice(1));
  if (args.includes('rename-session')) { state.sessions.delete(args[args.indexOf('-t') + 1]!.slice(1)); state.sessions.add(args.at(-1)!); }
  return ok();
};
const started = () => calls.filter((c) => c.includes('new-session'));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-agents-'));
  process.env.MINIONS_HOME = home;
  mkdirSync(join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo'), { recursive: true });
  calls = [];
  state = { box: true, sessions: new Set() };
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('agents', () => {
  it('creates numbered agents, each in its own tmux session with its own Claude session id', async () => {
    expect(await agentNew(ID, undefined, { runner })).toMatchObject({ name: 'agent-1', started: true, resumed: false });
    expect(await agentNew(ID, undefined, { runner })).toMatchObject({ name: 'agent-2' });
    expect(await agentNew(ID, 'docs', { runner })).toMatchObject({ name: 'docs' });
    const ids = started().map((c) => c.at(-1));
    expect(new Set(ids).size).toBe(3);
    expect(started()[0]).toEqual(expect.arrayContaining(['-s', 'agent-1', '-c', '/workspace/repo', 'claude', '--mcp-config', '/etc/minions/mcp.json', '--session-id']));
    expect((await agentList(ID, { runner })).map((a) => `${a.name} ${a.running}`)).toEqual(['agent-1 true', 'agent-2 true', 'docs true']);
  });

  it('starts a new agent at the path the project gave its clone, as the running container has it', async () => {
    state.config = '{"repo":"/app","ports":[8080]}';
    await agentNew(ID, 'a', { runner });
    expect(started()[0]).toEqual(expect.arrayContaining(['-s', 'a', '-c', '/app']));
    // Its dialog is then looked for under that path's name.
    const dir = join(projectPaths(ID).boxDir, 'internal', 'home', '.claude', 'projects', '-app');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${started()[0]!.at(-1)!}.jsonl`), '{}\n');
    await agentStop(ID, 'a', { runner });
    expect(await agentStart(ID, 'a', { runner })).toMatchObject({ started: true, resumed: true });
  });

  it('starts agents without the box\'s Playwright servers while Playwright is off for the project', async () => {
    state.mcp = JSON.stringify({ mcpServers: { browser: { command: 'playwright-mcp', args: ['--headless'] }, chrome: { command: 'npx', args: ['@playwright/mcp@latest', '--extension'] }, db: { command: 'db-mcp' } } });
    expect(await playwrightEnabled(ID)).toBe(true);
    await setPlaywright(ID, false);
    expect(await playwrightEnabled(ID)).toBe(false);
    await agentNew(ID, 'a', { runner });
    const args = started()[0]!;
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { db: { command: 'db-mcp' } } });
    await setPlaywright(ID, true);
    await agentNew(ID, 'b', { runner });
    expect(started()[1]).toEqual(expect.arrayContaining(['--mcp-config', '/etc/minions/mcp.json']));
  });

  it('renames an agent in its place in the list, a running one in its tmux session too', async () => {
    await agentNew(ID, undefined, { runner });
    await agentNew(ID, undefined, { runner });
    await agentStop(ID, 'agent-2', { runner });
    expect(await agentRename(ID, 'agent-1', 'taxes', { runner })).toEqual({ name: 'taxes', from: 'agent-1' });
    expect(calls.find((c) => c.includes('rename-session'))).toEqual(expect.arrayContaining(['rename-session', '-t', '=agent-1', 'taxes']));
    await agentRename(ID, 'agent-2', 'wiki', { runner });
    expect(calls.filter((c) => c.includes('rename-session'))).toHaveLength(1);
    expect((await agentList(ID, { runner })).map((a) => `${a.name} ${a.running}`)).toEqual(['taxes true', 'wiki false']);
    // The renamed one starts again with its own dialog.
    await agentStart(ID, 'wiki', { runner });
    expect(new Set(started().map((c) => c.at(-1))).size).toBe(2);
    await expect(agentRename(ID, 'taxes', 'wiki', { runner })).rejects.toThrow('exists already');
    for (const bad of ['Big', 'external', 'coordinator', '-x', '']) await expect(agentRename(ID, 'taxes', bad, { runner }), bad).rejects.toThrow();
    for (const none of ['nope', 'constructor', 'coordinator']) await expect(agentRename(ID, none, 'x', { runner }), none).rejects.toThrow('No agent named');
  });

  it('reads the title Claude Code gave a session from the terminal title, without its mark', () => {
    expect(claudeTitle('✳ Налоговый вычет за заявки в Германии')).toBe('Налоговый вычет за заявки в Германии');
    expect(claudeTitle('⠂ "Fix" the login')).toBe('"Fix" the login');
    for (const none of ['✳ Claude Code', 'some-host-PC-42', '', undefined, '✳ ']) expect(claudeTitle(none), String(none)).toBeUndefined();
  });

  it('lists each agent with the title of its session, and keeps the last one while it is stopped', async () => {
    await agentNew(ID, 'a', { runner });
    await agentNew(ID, 'b', { runner });
    state.titles = { a: '✳ Taxes for 2025', b: '✳ Claude Code' };
    expect((await agentList(ID, { runner })).map((x) => [x.name, x.title])).toEqual([['a', 'Taxes for 2025'], ['b', undefined]]);
    await agentStop(ID, 'a', { runner });
    expect((await agentList(ID, { runner }))[0]).toMatchObject({ name: 'a', running: false, title: 'Taxes for 2025' });
    await agentRename(ID, 'a', 'taxes', { runner });
    expect((await agentList(ID, { runner }))[0]).toMatchObject({ name: 'taxes', title: 'Taxes for 2025' });
  });

  it('takes an agent off the list, stopping it first, and keeps its dialog', async () => {
    await agentNew(ID, 'a', { runner });
    await agentNew(ID, 'b', { runner });
    const dir = join(projectPaths(ID).boxDir, 'internal', 'home', '.claude', 'projects', '-workspace-repo');
    mkdirSync(dir, { recursive: true });
    const dialog = join(dir, `${started()[0]!.at(-1)!}.jsonl`);
    writeFileSync(dialog, '{}\n');
    expect(await agentRemove(ID, 'a', { runner })).toEqual({ name: 'a', removed: true, stopped: true });
    expect((await agentList(ID, { runner })).map((x) => x.name)).toEqual(['b']);
    expect(state.sessions.has('a')).toBe(false);
    expect(existsSync(dialog)).toBe(true);
    await expect(agentRemove(ID, 'a', { runner })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // The name is free again.
    expect(await agentNew(ID, 'a', { runner })).toMatchObject({ name: 'a', resumed: false });
  });

  it('continues the dialog of an agent that has one, after its session is gone', async () => {
    await agentNew(ID, 'a', { runner });
    const session = started()[0]!.at(-1)!;
    state.sessions.clear();
    expect((await agentList(ID, { runner }))[0]).toMatchObject({ name: 'a', running: false });
    const dir = join(projectPaths(ID).boxDir, 'internal', 'home', '.claude', 'projects', '-workspace-repo');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${session}.jsonl`), '{}\n');
    calls = [];
    expect(await agentStart(ID, 'a', { runner })).toMatchObject({ started: true, resumed: true });
    expect(started()[0]!.slice(-2)).toEqual(['--resume', session]);
    expect(await agentStart(ID, 'a', { runner })).toMatchObject({ started: false });
  });

  it('finds the dialog where the box\'s Claude Code keeps it', async () => {
    await agentNew(ID, 'a', { runner });
    const session = started()[0]!.at(-1)!;
    state.sessions.clear();
    state.claude = join(home, 'moved');
    mkdirSync(join(state.claude, 'projects', '-workspace-repo'), { recursive: true });
    writeFileSync(join(state.claude, 'projects', '-workspace-repo', `${session}.jsonl`), '{}\n');
    calls = [];
    expect(await agentStart(ID, 'a', { runner })).toMatchObject({ started: true, resumed: true });
    expect(calls.find((c) => c[2] === 'sh')).toEqual(['exec', expect.any(String), 'sh', '-c', expect.stringContaining('${CLAUDE_CONFIG_DIR:-$HOME/.claude}'), `projects/-workspace-repo/${session}.jsonl`]);
  });

  it('stops only the named session and keeps the agent', async () => {
    await agentNew(ID, 'agent-1', { runner });
    await agentNew(ID, 'agent-10', { runner });
    expect(await agentStop(ID, 'agent-1', { runner })).toEqual({ name: 'agent-1', stopped: true });
    expect([...state.sessions]).toEqual(['agent-10']);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['kill-session', '-t', '=agent-1']));
    expect(await agentStop(ID, 'agent-1', { runner })).toEqual({ name: 'agent-1', stopped: false });
    expect((await agentList(ID, { runner })).map((a) => a.name)).toEqual(['agent-1', 'agent-10']);
    expect(attachArgs(ID, 'agent-1').slice(-3)).toEqual(['attach', '-t', '=agent-1']);
  });

  it('refuses a bad or taken name, an unknown agent and a stopped box', async () => {
    await expect(agentNew(ID, 'Bad Name', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    await agentNew(ID, 'a', { runner });
    await expect(agentNew(ID, 'a', { runner })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(agentStart(ID, 'nope', { runner })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    state.box = false;
    await expect(agentNew(ID, 'b', { runner })).rejects.toMatchObject({ code: 'PRECONDITION' });
    expect((await agentList(ID, { runner })).map((a) => `${a.name} ${a.running}`)).toEqual(['a false']);
  });
});
