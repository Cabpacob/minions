import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { agentList, agentNew, agentRead, agentRemove, agentSend, agentStart, agentStop, attachArgs, describeRead, EXTERNAL_NOTE } from '../../src/box/agents.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
let home: string;
let calls: string[][];
// `created`: when the tmux sessions started (seconds); `onSent`: what the agent does once a message reached it.
let state: { box: boolean; sessions: Set<string>; config?: string; claude?: string; created?: number; onSent?: (text: string) => void; screen?: string };
let pasted: string[];
const claudeDir = () => state.claude ?? join(projectPaths(ID).boxDir, 'internal', 'home', '.claude');
const runner: Runner = async (_cmd, args, opts) => {
  calls.push(args);
  if (args[0] === 'container') return state.box ? ok(`true img ${state.config ?? ''}\n`) : { code: 1, stdout: '', stderr: '' };
  // Claude Code's folder inside the box; an image may move it.
  if (args[2] === 'sh') {
    const file = join(claudeDir(), args.at(-1)!);
    if (!existsSync(file)) return { code: 1, stdout: '', stderr: '' };
    return ok(args[4]!.includes('tail -c') ? readFileSync(file, 'utf8') : '');
  }
  if (args.includes('list-sessions')) return state.sessions.size ? ok([...state.sessions].join('\n')) : { code: 1, stdout: '', stderr: 'no server' };
  if (args.includes('display-message')) return ok(`${state.created ?? 0}\n`);
  if (args.includes('capture-pane')) return ok(state.screen ?? '');
  if (args.includes('load-buffer')) pasted.push(opts?.input ?? '');
  if (args.includes('send-keys')) state.onSent?.(pasted.at(-1) ?? '');
  if (args.includes('new-session')) {
    state.sessions.add(args[args.indexOf('-s') + 1]!);
    if (args.at(-2) === '--') state.onSent?.(args.at(-1)!);
  }
  if (args.includes('kill-session')) state.sessions.delete(args.at(-1)!.slice(1));
  return ok();
};
const started = () => calls.filter((c) => c.includes('new-session'));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-agents-'));
  process.env.MINIONS_HOME = home;
  mkdirSync(join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo'), { recursive: true });
  calls = [];
  pasted = [];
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

describe('messages', () => {
  // A clock the test moves: a wait passes at once and still counts.
  let clock: number;
  let waits: number[];
  const now = () => new Date(clock);
  const sleep = async (ms: number) => { waits.push(ms); clock += ms; };
  const deps = () => ({ runner, now, sleep });
  const session = (name: string) => (JSON.parse(readFileSync(join(projectPaths(ID).boxDir, 'agents.json'), 'utf8')) as { agents: Record<string, { session: string }> }).agents[name]!.session;
  const dialogOf = (name: string) => join(claudeDir(), 'projects', '-workspace-repo', `${session(name)}.jsonl`);
  const write = (name: string, ...entries: object[]) => {
    mkdirSync(dirname(dialogOf(name)), { recursive: true });
    appendFileSync(dialogOf(name), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  };
  const got = (text: string) => ({ type: 'user', timestamp: now().toISOString(), message: { role: 'user', content: text } });
  const answered = (text: string, stop = 'end_turn') => ({ type: 'assistant', timestamp: now().toISOString(), message: { role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] } });
  const login = (value = 'login-value-of-this-box-4821') => {
    mkdirSync(claudeDir(), { recursive: true });
    writeFileSync(join(claudeDir(), '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: value } }));
  };
  const tmuxCalls = () => calls.filter((c) => c.includes('tmux')).map((c) => c.slice(c.indexOf('tmux') + 3));

  beforeEach(async () => {
    clock = Date.UTC(2026, 11, 25, 12, 0, 0);
    waits = [];
    await agentNew(ID, 'a', { runner });
    login();
    calls = [];
  });

  it('types a message into a running agent as one paste, then the key that sends it', async () => {
    state.onSent = (text) => write('a', got(text));
    expect(await agentSend(ID, 'a', 'Merge host/main into main.\nThen run the tests.', deps())).toEqual({ name: 'a', started: false, delivery: 'taken' });
    expect(pasted).toEqual(['Merge host/main into main.\nThen run the tests.']);
    const [load, paste, enter] = tmuxCalls().filter((c) => ['load-buffer', 'paste-buffer', 'send-keys'].includes(c[0]!));
    const buffer = load![2]!;
    expect(load).toEqual(['load-buffer', '-b', buffer, '-']);
    // In brackets, so that the line end inside it sends nothing; the buffer goes with the paste.
    expect(paste).toEqual(['paste-buffer', '-p', '-d', '-b', buffer, '-t', '=a:']);
    expect(enter).toEqual(['send-keys', '-t', '=a:', 'Enter']);
    expect(calls.find((c) => c.includes('load-buffer'))!.slice(0, 2)).toEqual(['exec', '-i']);
    expect(calls.some((c) => c.includes('new-session'))).toBe(false);
    // Another message gets a buffer of its own.
    await agentSend(ID, 'a', 'again', deps());
    expect(tmuxCalls().filter((c) => c[0] === 'load-buffer')[1]![2]).not.toBe(buffer);
  });

  it('tells the agent that the external agent writes, and not when the owner does', async () => {
    state.onSent = (text) => write('a', got(text));
    expect(await agentSend(ID, 'a', 'Read docs/brief.md.', { ...deps(), from: 'external' })).toMatchObject({ delivery: 'taken' });
    await agentSend(ID, 'a', '/model', deps());
    expect(pasted).toEqual([`${EXTERNAL_NOTE}\n\nRead docs/brief.md.`, '/model']);
    // Whatever the external agent writes, the line does not begin with what Claude Code takes for a command.
    expect(EXTERNAL_NOTE).toMatch(/^\[Message from the project's external agent/);
  });

  it('starts a stopped agent with the message as its first input', async () => {
    write('a', got('earlier'), answered('done'));
    state.sessions.clear();
    state.onSent = (text) => write('a', got(text));
    expect(await agentSend(ID, 'a', '- pick this up', { ...deps(), from: 'external' })).toEqual({ name: 'a', started: true, delivery: 'taken' });
    const start = calls.find((c) => c.includes('new-session'))!;
    expect(start.slice(-4)).toEqual(['--resume', session('a'), '--', `${EXTERNAL_NOTE}\n\n- pick this up`]);
    expect(calls.some((c) => c.includes('load-buffer') || c.includes('send-keys'))).toBe(false);
  });

  it('waits for an agent that only just started, which does not read its terminal yet', async () => {
    state.created = clock / 1000 - 2;
    state.onSent = (text) => write('a', got(text));
    await agentSend(ID, 'a', 'hello', deps());
    expect(waits[0]).toBe(4000);
    state.created = clock / 1000 - 60;
    waits = [];
    await agentSend(ID, 'a', 'hello again', deps());
    expect(waits[0]).toBe(300);
  });

  it('says that the message waits in the queue of an agent in a turn', async () => {
    write('a', got('long task'), answered('on it', 'tool_use'));
    state.onSent = (text) => write('a', { type: 'queue-operation', operation: 'enqueue', timestamp: now().toISOString(), content: text });
    expect(await agentSend(ID, 'a', 'one more thing', deps())).toMatchObject({ started: false, delivery: 'queued' });
  });

  it('says when the dialog never shows the message', async () => {
    // The same words in an older turn do not count.
    write('a', { ...got('are you there?'), timestamp: new Date(clock - 60_000).toISOString() }, answered('yes'));
    expect(await agentSend(ID, 'a', 'are you there?', deps())).toMatchObject({ delivery: 'unconfirmed' });
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(12_000);
  });

  it('types only what can be typed: a control character would be a key in the agent\'s terminal', async () => {
    await agentSend(ID, 'a', 'one\u001b[201~\u0003two\r\nthree\u0007\tend\u009b', deps());
    expect(pasted).toEqual(['one[201~two\nthree\tend']);
  });

  it('refuses when no one could answer, and does not type into a question', async () => {
    await expect(agentSend(ID, 'nope', 'hi', deps())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(agentSend(ID, 'coordinator', 'hi', deps())).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringContaining('minions team') });
    await expect(agentSend(ID, 'a', ' \n\u0007', deps())).rejects.toMatchObject({ code: 'PRECONDITION', message: 'There is no message to send.' });
    await expect(agentSend(ID, 'a', 'я'.repeat(4001), deps())).rejects.toMatchObject({ code: 'PRECONDITION', hint: expect.stringContaining('minions box push') });
    write('a', got('plan it'), { type: 'assistant', timestamp: now().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: {} }] } });
    await expect(agentSend(ID, 'a', 'hi', deps())).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringContaining('asked a question') });
    rmSync(join(claudeDir(), '.credentials.json'));
    await expect(agentSend(ID, 'a', 'hi', deps())).rejects.toMatchObject({ code: 'PRECONDITION', hint: expect.stringContaining('/login') });
    state.box = false;
    await expect(agentSend(ID, 'a', 'hi', deps())).rejects.toMatchObject({ code: 'PRECONDITION', message: 'The box is not running.' });
    expect(pasted).toEqual([]);
  });

  it('reads the message an agent got last, its answer and whether it still works', async () => {
    expect(await agentRead(ID, 'a', deps())).toEqual({ name: 'a', running: true, state: 'none', request: null, reply: [], queued: [], at: null });
    write('a', got('Merge host/main into main.'), answered('Looking.', 'tool_use'));
    expect(await agentRead(ID, 'a', deps())).toMatchObject({ state: 'working', request: { text: 'Merge host/main into main.' }, reply: ['Looking.'] });
    write('a', answered('Merged: main is at 867f4be.'));
    expect(await agentRead(ID, 'a', deps())).toMatchObject({ running: true, state: 'waiting', reply: ['Looking.', 'Merged: main is at 867f4be.'] });
    // Its dialog is still read when its session is gone.
    state.sessions.clear();
    expect(await agentRead(ID, 'a', { ...deps(), screen: true })).toMatchObject({ running: false, state: 'stopped', reply: ['Looking.', 'Merged: main is at 867f4be.'] });
    await expect(agentRead(ID, 'workers', deps())).rejects.toMatchObject({ code: 'PRECONDITION' });
    await expect(agentRead(ID, 'nope', deps())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    state.box = false;
    await expect(agentRead(ID, 'a', deps())).rejects.toMatchObject({ code: 'PRECONDITION' });
  });

  it('waits for the end of the turn, and not longer than asked', async () => {
    write('a', got('run the tests'), answered('Running.', 'tool_use'));
    let reads = 0;
    const counting: Runner = async (cmd, args, opts) => {
      if (args[2] === 'sh' && args[4]!.includes('tail -c') && ++reads === 3) write('a', answered('536 tests pass.'));
      return runner(cmd, args, opts);
    };
    expect(await agentRead(ID, 'a', { ...deps(), runner: counting, waitMs: 60_000 })).toMatchObject({ state: 'waiting', reply: ['Running.', '536 tests pass.'] });
    expect(waits).toEqual([2000, 2000]);
    write('a', got('and again'), answered('Running.', 'tool_use'));
    waits = [];
    expect(await agentRead(ID, 'a', { ...deps(), waitMs: 5000 })).toMatchObject({ state: 'working' });
    expect(waits).toEqual([2000, 2000, 2000]);
    waits = [];
    await agentRead(ID, 'a', deps());
    expect(waits).toEqual([]);
  });

  it('shows the terminal when asked, and masks a secret of the box in all it gives', async () => {
    mkdirSync(join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo'), { recursive: true });
    writeFileSync(join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo', '.env'), 'PORTAL_PASSWORD=hunter2-of-the-portal\n');
    write('a', got('what is the login? login-value-of-this-box-4821'), answered('It is login-value-of-this-box-4821, and the portal takes hunter2-of-the-portal.'));
    state.screen = '\n\n  ● It is login-value-of-this-box-4821   \n\n\n\n\n\n\n  > \n\n';
    const r = await agentRead(ID, 'a', { ...deps(), screen: true });
    expect(JSON.stringify(r)).not.toMatch(/login-value-of-this-box|hunter2/);
    expect(r.reply[0]).toMatch(/^It is \[REDACTED\**\], and the portal takes \[REDACTED/);
    // A mask is as long as what it hides; the spaces after a line are gone, and so are the empty lines around the
    // screen and all but two of those Claude Code leaves between its last words and its input line.
    expect(r.screen).toBe(`  ● It is [REDACTED${'*'.repeat('login-value-of-this-box-4821'.length - 10)}]\n\n\n  >`);
    expect(calls.find((c) => c.includes('capture-pane'))!.slice(-5)).toEqual(['capture-pane', '-p', '-J', '-t', '=a:']);
    expect((await agentRead(ID, 'a', deps())).screen).toBeUndefined();
  });

  it('puts it into words for a reader that sees nothing else of the agent', () => {
    const at = (s: number) => new Date(clock - s * 1000).toISOString();
    const base = { name: 'a', running: true, request: { at: at(200), text: 'Merge host/main into main.' }, reply: ['Looking.', 'Merged: main is at 867f4be.'], queued: [], at: at(30) };
    expect(describeRead({ ...base, state: 'waiting' }, now())).toBe([
      'a: its turn is over (30 seconds ago); it waits for a message.', 'It got, 3 minutes ago:', 'Merge host/main into main.', 'It answered:', 'Looking.\n\nMerged: main is at 867f4be.'].join('\n'));
    expect(describeRead({ ...base, state: 'working', reply: [], queued: ['one more thing'] }, now())).toBe([
      'a: working; its dialog last moved 30 seconds ago.', 'It got, 3 minutes ago:', 'Merge host/main into main.', 'It has said nothing yet.', 'Typed while it worked and not read yet:', '- one more thing'].join('\n'));
    expect(describeRead({ ...base, state: 'asking', reply: ['Which city?'] }, now())).toMatch(/^a: it asked a question in its terminal \(30 seconds ago\) and waits for the owner's answer there\. It takes no message until then\.\n.*\nIt answered:\nWhich city\?$/s);
    expect(describeRead({ name: 'a', running: true, state: 'none', request: null, reply: [], queued: [], at: null }, now())).toBe('a: running; it has not got a message yet.');
    expect(describeRead({ ...base, running: false, state: 'stopped', at: at(7300), screen: '' }, now())).toMatch(/^a: stopped; its dialog last moved 2 hours ago\. `minions agent send` starts it with a message\.\n[\s\S]*\nIts terminal now:\n\(empty\)$/);
    const long = describeRead({ ...base, state: 'waiting', reply: ['x'.repeat(13_000), 'the end'] }, now());
    expect(long).toContain('It answered (the beginning is left out):');
    expect(long.endsWith('the end')).toBe(true);
    expect(long.length).toBeLessThan(12_300);
  });
});
