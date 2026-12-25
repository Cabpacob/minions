// Internal agents: Claude Code sessions in tmux inside the box (docs/design/boxes.md, step 2.7). Each agent has a
// name and a fixed Claude session id, so its dialog continues after the box restarts. A message for an agent is
// typed into its terminal, as the owner types there, and its answer is read from its dialog (step 2.16).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { atomicWrite, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { maskResponse, nearbySecrets } from '../data/tool-output.js';
import { boxState, claudeHas, containerName, type BoxState } from './box.js';
import { stampedRepo } from './config.js';
import { holds, readDialog, type DialogState, type DialogView } from './dialog.js';
import { REPO_DIR } from './seed.js';
import { COORDINATOR, teamOn, teamRunning, teamStart, teamStop, WORKERS } from './team.js';

interface Agent { session: string; cwd: string; created: string }
interface Registry { agents: Record<string, Agent> }
export interface AgentDeps { runner?: Runner; now?: () => Date }
export interface TalkDeps extends AgentDeps { sleep?: (ms: number) => Promise<void> }

const SOCKET = 'agents';
// The MCP servers of the box's agents: empty in the box image, replaced by a project's image.
export const MCP_CONFIG = '/etc/minions/mcp.json';
const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
// The team's coordinator and the log of its workers stand in the list like agents; they are not made or removed here.
const ofTeam = (name: string) => name === COORDINATOR || name === WORKERS;
const registryPath = (projectId: string) => join(projectPaths(projectId).boxDir, 'agents.json');
const load = async (projectId: string): Promise<Registry> => (await readJsonIfExists<Registry>(registryPath(projectId))) ?? { agents: {} };
const tmux = (projectId: string, args: string[]) => ['exec', containerName(projectId), 'tmux', '-L', SOCKET, ...args];
export const attachArgs = (projectId: string, name: string, term = process.env.TERM ?? 'xterm-256color') =>
  ['exec', '-it', '-e', `TERM=${term}`, containerName(projectId), 'tmux', '-L', SOCKET, '-u', 'attach', '-t', `=${name}`];

// Claude Code keeps a dialog in its folder as projects/<cwd, every other character as a dash>/<session id>.jsonl.
const dialog = (a: Agent) => `projects/${a.cwd.replace(/[^A-Za-z0-9]/g, '-')}/${a.session}.jsonl`;

async function requireBox(projectId: string, runner: Runner): Promise<NonNullable<BoxState>> {
  const box = await boxState(projectId, runner);
  if (!box?.running) throw new MinionsError('PRECONDITION', 'The box is not running.', 'Run `minions box up`.');
  return box;
}

async function running(projectId: string, runner: Runner): Promise<Set<string>> {
  const r = await runner('docker', tmux(projectId, ['list-sessions', '-F', '#{session_name}']), { allowFailure: true });
  return new Set(r.code === 0 ? r.stdout.split('\n').filter(Boolean) : []);
}

/** `prompt` is the first thing the started agent reads, as if it had been typed once its terminal was up. */
export async function agentStart(projectId: string, name: string, o: AgentDeps & { prompt?: string } = {}) {
  const runner = o.runner ?? run;
  if (ofTeam(name)) return { ...(await teamStart(projectId, { runner })), name, resumed: false };
  const agent = (await load(projectId)).agents[name];
  if (!agent) throw new MinionsError('NOT_FOUND', `No agent named ${name}.`, 'See `minions agent list`, or create one with `minions agent new`.');
  await requireBox(projectId, runner);
  if ((await running(projectId, runner)).has(name)) return { name, started: false, resumed: false };
  const resumed = await claudeHas(projectId, dialog(agent), runner);
  await runner('docker', tmux(projectId, ['new-session', '-d', '-s', name, '-x', '200', '-y', '50', '-c', agent.cwd,
    'claude', '--mcp-config', MCP_CONFIG, resumed ? '--resume' : '--session-id', agent.session, ...(o.prompt ? ['--', o.prompt] : [])]));
  return { name, started: true, resumed };
}

export async function agentNew(projectId: string, name: string | undefined, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const reg = await load(projectId);
  let chosen = name;
  for (let n = 1; !chosen; n++) if (!reg.agents[`agent-${n}`]) chosen = `agent-${n}`;
  if (chosen === 'external') throw new MinionsError('PRECONDITION', 'The name external belongs to the external agent.', 'Start that one with `minions agent external`.');
  if (ofTeam(chosen)) throw new MinionsError('PRECONDITION', `The name ${chosen} belongs to the minions team.`, 'Turn the team on with `minions box team on`.');
  if (!NAME.test(chosen)) throw new MinionsError('PRECONDITION', `'${chosen}' is not a usable agent name.`, 'Use lowercase letters, digits and dashes, at most 31 characters.');
  if (reg.agents[chosen]) throw new MinionsError('CONFLICT', `An agent named ${chosen} exists already.`, 'Pick another name, or attach to it with `minions agent attach`.');
  const box = await requireBox(projectId, runner);
  // The clone's own path when the project gave it one (.minions/box.json), as this container was started.
  const cwd = existsSync(join(projectPaths(projectId).boxDir, 'internal', 'workspace', 'repo')) ? stampedRepo(box.config) ?? REPO_DIR : '/workspace';
  reg.agents[chosen] = { session: randomUUID(), cwd, created: (o.now ?? (() => new Date()))().toISOString() };
  await atomicWrite(registryPath(projectId), `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  return agentStart(projectId, chosen, o);
}

export async function agentList(projectId: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const box = !!(await boxState(projectId, runner))?.running;
  const up = box ? await running(projectId, runner) : new Set<string>();
  const own: { name: string; running: boolean; cwd: string; created: string; team?: true }[] =
    Object.entries((await load(projectId)).agents).map(([name, a]) => ({ name, running: up.has(name), cwd: a.cwd, created: a.created }));
  if (!(await teamOn(projectId))) return own;
  const live = box && await teamRunning(projectId, runner);
  return [...[COORDINATOR, WORKERS].map((name) => ({ name, running: live, cwd: '', created: '', team: true as const })), ...own];
}

export async function agentStop(projectId: string, name: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  if (ofTeam(name)) return { ...(await teamStop(projectId, { runner })), name };
  if (!(await load(projectId)).agents[name]) throw new MinionsError('NOT_FOUND', `No agent named ${name}.`, 'See `minions agent list`.');
  const was = (await boxState(projectId, runner))?.running ? (await running(projectId, runner)).has(name) : false;
  if (was) await runner('docker', tmux(projectId, ['kill-session', '-t', `=${name}`]));
  return { name, stopped: was };
}

/** Takes an agent off the list, stopping it first. Its dialog stays in the box and can be continued with /resume. */
export async function agentRemove(projectId: string, name: string, o: AgentDeps = {}) {
  if (ofTeam(name)) throw new MinionsError('PRECONDITION', `${name} belongs to the minions team.`, 'Turn the team off with `minions box team off`.');
  const stopped = await agentStop(projectId, name, o);
  const reg = await load(projectId);
  delete reg.agents[name];
  await atomicWrite(registryPath(projectId), `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  return { name, removed: true, stopped: stopped.stopped };
}

// What an agent reads first in a message of the external agent: who writes, and how its answer is read. It stands
// in the message itself, since an agent whose dialog began on an older image was never told (/etc/claude-code).
export const EXTERNAL_NOTE = '[Message from the project\'s external agent: the owner\'s agent in the project folder on their machine. '
  + 'It cannot look into this box and reads only the text of your answer. Say there what you did and where it is, and put what you need to ask into the answer itself.]';
// A started agent gets its message as one argument of a tmux command, which takes 16 KiB in all.
const MAX_MESSAGE_BYTES = 8000;
const TAIL_BYTES = 2 * 1024 * 1024;
// Claude Code does not read its terminal in its first seconds: what is typed then is lost.
const SETTLE_MS = 6000;
const CONFIRM_MS = { typed: 12_000, started: 45_000 };
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// Only what can be typed: a control character would be a key press in the agent's terminal.
const typed = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();

function known(name: string, agents: Record<string, Agent>, verb: string): Agent {
  if (ofTeam(name)) throw new MinionsError('PRECONDITION', `${name} belongs to the minions team: it ${verb}.`, 'The owner talks to the coordinator in its terminal (`minions agent attach coordinator`, or its tab in the web UI).');
  const agent = agents[name];
  if (!agent) throw new MinionsError('NOT_FOUND', `No agent named ${name}.`, 'See `minions agent list`, or create one with `minions agent new`.');
  return agent;
}

// The end of the agent's dialog, or nothing when it has none. The box is asked, as for whether the dialog is
// there: an image may have moved Claude Code's folder.
async function dialogTail(projectId: string, agent: Agent, runner: Runner): Promise<string> {
  const r = await runner('docker', ['exec', containerName(projectId), 'sh', '-c', `tail -c ${TAIL_BYTES} "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/$0"`, dialog(agent)], { allowFailure: true, timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout : '';
}

/**
 * Types a message into an agent's terminal, as the owner types there, and says what became of it: `taken` (the
 * agent's dialog shows it), `queued` (the agent is in a turn and reads it at its next step) or `unconfirmed` (the
 * dialog does not show it: the terminal holds something that waits for the owner). A stopped agent is started with
 * the message as its first input.
 */
export async function agentSend(projectId: string, name: string, message: string, o: TalkDeps & { from?: 'external' } = {}) {
  const runner = o.runner ?? run;
  const now = o.now ?? (() => new Date());
  const sleep = o.sleep ?? pause;
  const agent = known(name, (await load(projectId)).agents, 'takes no message this way');
  const body = typed(message);
  if (!body) throw new MinionsError('PRECONDITION', 'There is no message to send.', 'Give it after the agent\'s name: `minions agent send <name> \'<message>\'`.');
  const text = o.from === 'external' ? `${EXTERNAL_NOTE}\n\n${body}` : body;
  if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new MinionsError('PRECONDITION', `The message is longer than ${MAX_MESSAGE_BYTES} bytes.`, 'Put what is long into a file of the repository, commit it, send the commit with `minions box push`, and name the file in a short message.');
  }
  await requireBox(projectId, runner);
  if (!(await claudeHas(projectId, '.credentials.json', runner))) {
    throw new MinionsError('PRECONDITION', 'The box has no Claude login yet, so its agents cannot answer.', 'The owner logs in once per box: they open an internal agent\'s terminal (the minions web page, or `minions agent attach <name>`) and run /login.');
  }
  // The dialog's clock is the box's, which is this machine's; two seconds for an entry written just before.
  const since = new Date(now().getTime() - 2000).toISOString();
  const started = !(await running(projectId, runner)).has(name) && (await agentStart(projectId, name, { runner, prompt: text })).started;
  if (!started) {
    if (readDialog(await dialogTail(projectId, agent, runner)).state === 'asking') {
      throw new MinionsError('PRECONDITION', `${name} asked a question in its terminal and waits for the answer there: a message typed now would land in that question.`, 'Tell the owner: they answer it in the agent\'s terminal.');
    }
    const target = `=${name}:`;
    const created = Number((await runner('docker', tmux(projectId, ['display-message', '-p', '-t', target, '#{session_created}']), { allowFailure: true })).stdout.trim()) * 1000;
    const young = created ? SETTLE_MS - (now().getTime() - created) : 0;
    if (young > 0) await sleep(Math.min(young, SETTLE_MS));
    const buffer = `minions-${randomUUID().slice(0, 8)}`;
    await runner('docker', ['exec', '-i', containerName(projectId), 'tmux', '-L', SOCKET, 'load-buffer', '-b', buffer, '-'], { input: text });
    // One paste, so that a line end inside the message does not send its first line alone; then the key that sends.
    await runner('docker', tmux(projectId, ['paste-buffer', '-p', '-d', '-b', buffer, '-t', target]));
    await sleep(300);
    await runner('docker', tmux(projectId, ['send-keys', '-t', target, 'Enter']));
  }
  let delivery: 'taken' | 'queued' | 'unconfirmed' = 'unconfirmed';
  for (let waited = 0, limit = started ? CONFIRM_MS.started : CONFIRM_MS.typed; ; waited += 500) {
    const view = readDialog(await dialogTail(projectId, agent, runner));
    if (view.request && view.request.at >= since && holds(view.request.text, body)) delivery = 'taken';
    else if (view.queued.some((q) => holds(q, body))) delivery = 'queued';
    if (delivery !== 'unconfirmed' || waited >= limit) break;
    await sleep(500);
  }
  return { name, started, delivery };
}

export interface AgentReport {
  name: string; running: boolean; state: 'stopped' | DialogState;
  request: DialogView['request']; reply: string[]; queued: string[]; at: string | null; screen?: string;
}

/**
 * What an agent got last and what it has said since, from its dialog, and whether it still works. With `waitMs`
 * it answers once the agent's turn is over, or when that time is. `screen` adds the terminal as it is now.
 */
export async function agentRead(projectId: string, name: string, o: TalkDeps & { waitMs?: number; screen?: boolean } = {}): Promise<AgentReport> {
  const runner = o.runner ?? run;
  const sleep = o.sleep ?? pause;
  const agent = known(name, (await load(projectId)).agents, 'is not read this way');
  await requireBox(projectId, runner);
  let up = false;
  let view = readDialog('');
  for (let waited = 0; ; waited += 2000) {
    up = (await running(projectId, runner)).has(name);
    view = readDialog(await dialogTail(projectId, agent, runner));
    if (!up || view.state !== 'working' || waited >= (o.waitMs ?? 0)) break;
    await sleep(2000);
  }
  const screen = o.screen && up
    // The screen without the space Claude Code leaves empty: the ends of its lines, and all but two of a run of empty lines.
    ? (await runner('docker', tmux(projectId, ['capture-pane', '-p', '-J', '-t', `=${name}:`]), { allowFailure: true })).stdout.replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '').replace(/\n{4,}/g, '\n\n\n')
    : undefined;
  // As for a tool's output inside the box: a secret of the box does not travel on in what is read here.
  const boxDir = projectPaths(projectId).boxDir;
  const secrets = await nearbySecrets(join(boxDir, 'internal', 'home'), join(boxDir, 'internal', 'workspace', 'repo'));
  const masked = maskResponse({ request: view.request?.text ?? '', reply: view.reply, queued: view.queued, screen: screen ?? '' }, secrets).response as { request: string; reply: string[]; queued: string[]; screen: string };
  return {
    name, running: up, state: up ? view.state : 'stopped', request: view.request ? { at: view.request.at, text: masked.request } : null,
    reply: masked.reply, queued: masked.queued, at: view.at, ...(screen === undefined ? {} : { screen: masked.screen }),
  };
}

const ago = (at: string | null, now: Date): string => {
  const s = at ? Math.round((now.getTime() - Date.parse(at)) / 1000) : NaN;
  if (!Number.isFinite(s)) return 'at an unknown time';
  if (s < 90) return `${Math.max(s, 0)} seconds ago`;
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  return s < 172_800 ? `${Math.round(s / 3600)} hours ago` : `on ${at!.slice(0, 10)}`;
};
const REPLY_CHARS = 12_000;

/** `agentRead` in words, for a reader that sees nothing else of the agent. */
export function describeRead(r: AgentReport, now: Date = new Date()): string {
  const moved = ago(r.at, now);
  const lines = [{
    stopped: `${r.name}: stopped${r.at ? `; its dialog last moved ${moved}` : ''}. \`minions agent send\` starts it with a message.`,
    none: `${r.name}: running; it has not got a message yet.`,
    working: `${r.name}: working; its dialog last moved ${moved}.`,
    waiting: `${r.name}: its turn is over (${moved}); it waits for a message.`,
    asking: `${r.name}: it asked a question in its terminal (${moved}) and waits for the owner's answer there. It takes no message until then.`,
  }[r.state]];
  if (r.request) lines.push(`It got, ${ago(r.request.at, now)}:`, r.request.text.length > 1000 ? `${r.request.text.slice(0, 1000)}…` : r.request.text);
  let reply = r.reply.join('\n\n');
  const cut = reply.length > REPLY_CHARS;
  if (cut) reply = reply.slice(-REPLY_CHARS);
  if (reply) lines.push(`${r.state === 'working' ? 'So far it has said' : 'It answered'}${cut ? ' (the beginning is left out)' : ''}:`, reply);
  else if (r.request) lines.push(r.state === 'working' ? 'It has said nothing yet.' : 'It has said nothing since.');
  if (r.queued.length) lines.push('Typed while it worked and not read yet:', ...r.queued.map((q) => `- ${q.length > 300 ? `${q.slice(0, 300)}…` : q}`));
  if (r.screen !== undefined) lines.push('Its terminal now:', r.screen || '(empty)');
  return lines.join('\n');
}
