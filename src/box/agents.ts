// Internal agents: Claude Code sessions in tmux inside the box (docs/design/boxes.md, step 2.7). Each agent has a
// name and a fixed Claude session id, so its dialog continues after the box restarts.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { atomicWrite, exists, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { boxState, claudeHas, containerName, type BoxState } from './box.js';
import { stampedRepo } from './config.js';
import { REPO_DIR } from './seed.js';
import { COORDINATOR, teamOn, teamRunning, teamStart, teamStop, WORKERS } from './team.js';

interface Agent { session: string; cwd: string; created: string }
interface Registry { agents: Record<string, Agent> }
export interface AgentDeps { runner?: Runner; now?: () => Date }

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

// Playwright for the agents of a box, on unless the owner turned it off (docs/design/web-client.md). It reaches an
// agent when it starts.
const noPlaywright = (projectId: string) => join(projectPaths(projectId).dir, 'no-playwright');
export const playwrightEnabled = async (projectId: string) => !(await exists(noPlaywright(projectId)));
export async function setPlaywright(projectId: string, on: boolean): Promise<void> {
  if (on) { await rm(noPlaywright(projectId), { force: true }); return; }
  await mkdir(projectPaths(projectId).dir, { recursive: true, mode: 0o700 });
  await writeFile(noPlaywright(projectId), '');
}

// The box's MCP servers but those that run Playwright, as the JSON --mcp-config takes.
async function mcpWithoutPlaywright(projectId: string, runner: Runner): Promise<string> {
  const r = await runner('docker', ['exec', containerName(projectId), 'cat', MCP_CONFIG], { allowFailure: true });
  let servers: Record<string, { command?: unknown; args?: unknown }> = {};
  try { servers = (JSON.parse(r.stdout) as { mcpServers?: typeof servers }).mcpServers ?? {}; } catch { /* the box has none */ }
  return JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(servers).filter(([, v]) => !/playwright/i.test(JSON.stringify([v.command, v.args])))) });
}

// Claude Code shows the title it made for its session as the terminal's title, after a mark of its state ("✳ " while
// it waits), and tmux keeps it as the pane's title. One without the mark, or Claude Code's own name, is no title.
export function claudeTitle(raw: string | undefined): string | undefined {
  const title = /^[^\p{L}\p{N}\s]+\s+(.+)$/u.exec(raw?.trim() ?? '')?.[1]?.trim().slice(0, 200);
  return title && title !== 'Claude Code' ? title : undefined;
}

/** Each line of `<name>\t<pane title>` as the name and the title Claude Code gave its session. */
export const titledSessions = (lines: string) => new Map(lines.split('\n').filter(Boolean).map((l): [string, string | undefined] => {
  const tab = l.indexOf('\t');
  return tab < 0 ? [l, undefined] : [l.slice(0, tab), claudeTitle(l.slice(tab + 1))];
}));
export const SESSIONS_FORMAT = '#{session_name}\t#{pane_title}';

async function running(projectId: string, runner: Runner): Promise<Map<string, string | undefined>> {
  const r = await runner('docker', tmux(projectId, ['list-sessions', '-F', SESSIONS_FORMAT]), { allowFailure: true });
  return r.code === 0 ? titledSessions(r.stdout) : new Map();
}
// The last title of each agent's session, for when it does not run; this node's memory is enough for that.
const lastTitles = new Map<string, string>();

export async function agentStart(projectId: string, name: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  if (ofTeam(name)) return { ...(await teamStart(projectId, { runner })), name, resumed: false };
  const agent = (await load(projectId)).agents[name];
  if (!agent) throw new MinionsError('NOT_FOUND', `No agent named ${name}.`, 'See `minions agent list`, or create one with `minions agent new`.');
  await requireBox(projectId, runner);
  if ((await running(projectId, runner)).has(name)) return { name, started: false, resumed: false };
  const resumed = await claudeHas(projectId, dialog(agent), runner);
  const mcp = await playwrightEnabled(projectId) ? MCP_CONFIG : await mcpWithoutPlaywright(projectId, runner);
  await runner('docker', tmux(projectId, ['new-session', '-d', '-s', name, '-x', '200', '-y', '50', '-c', agent.cwd,
    'claude', '--mcp-config', mcp, resumed ? '--resume' : '--session-id', agent.session]));
  return { name, started: true, resumed };
}

function checkNewName(reg: Registry, name: string): void {
  if (name === 'external') throw new MinionsError('PRECONDITION', 'The name external belongs to the external agent.', 'Start that one with `minions agent external`.');
  if (ofTeam(name)) throw new MinionsError('PRECONDITION', `The name ${name} belongs to the minions team.`, 'Turn the team on with `minions box team on`.');
  if (!NAME.test(name)) throw new MinionsError('PRECONDITION', `'${name}' is not a usable agent name.`, 'Use lowercase letters, digits and dashes, at most 31 characters.');
  if (Object.hasOwn(reg.agents, name)) throw new MinionsError('CONFLICT', `An agent named ${name} exists already.`, 'Pick another name, or attach to it with `minions agent attach`.');
}

export async function agentNew(projectId: string, name: string | undefined, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const reg = await load(projectId);
  let chosen = name;
  for (let n = 1; !chosen; n++) if (!reg.agents[`agent-${n}`]) chosen = `agent-${n}`;
  checkNewName(reg, chosen);
  const box = await requireBox(projectId, runner);
  // The clone's own path when the project gave it one (.minions/box.json), as this container was started.
  const cwd = existsSync(join(projectPaths(projectId).boxDir, 'internal', 'workspace', 'repo')) ? stampedRepo(box.config) ?? REPO_DIR : '/workspace';
  reg.agents[chosen] = { session: randomUUID(), cwd, created: (o.now ?? (() => new Date()))().toISOString() };
  await atomicWrite(registryPath(projectId), `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  return agentStart(projectId, chosen, o);
}

type Listed = { name: string; running: boolean; cwd: string; created: string; title?: string; team?: true };

export async function agentList(projectId: string, o: AgentDeps = {}): Promise<Listed[]> {
  const runner = o.runner ?? run;
  const box = !!(await boxState(projectId, runner))?.running;
  const up = box ? await running(projectId, runner) : new Map<string, string | undefined>();
  const own: Listed[] =
    Object.entries((await load(projectId)).agents).map(([name, a]) => {
      const now = up.get(name);
      if (now) lastTitles.set(a.session, now);
      const title = now ?? lastTitles.get(a.session);
      return { name, running: up.has(name), cwd: a.cwd, created: a.created, ...(title ? { title } : {}) };
    });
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

/** Gives an agent another name, in its place in the list; one that runs keeps running, its terminals attached. */
export async function agentRename(projectId: string, from: string, to: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const reg = await load(projectId);
  if (ofTeam(from) || !Object.hasOwn(reg.agents, from)) throw new MinionsError('NOT_FOUND', `No agent named ${from}.`, 'See `minions agent list`.');
  checkNewName(reg, to);
  if ((await boxState(projectId, runner))?.running && (await running(projectId, runner)).has(from)) {
    await runner('docker', tmux(projectId, ['rename-session', '-t', `=${from}`, to]));
  }
  reg.agents = Object.fromEntries(Object.entries(reg.agents).map(([name, a]) => [name === from ? to : name, a]));
  await atomicWrite(registryPath(projectId), `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  return { name: to, from };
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
