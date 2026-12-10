// Internal agents: Claude Code sessions in tmux inside the box (docs/design/boxes.md, step 2.7). Each agent has a
// name and a fixed Claude session id, so its dialog continues after the box restarts.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { atomicWrite, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { boxState, containerName } from './box.js';
import { REPO_DIR } from './seed.js';

interface Agent { session: string; cwd: string; created: string }
interface Registry { agents: Record<string, Agent> }
export interface AgentDeps { runner?: Runner; now?: () => Date }

const SOCKET = 'agents';
// The MCP servers of the box's agents: empty in the box image, replaced by a project's image.
export const MCP_CONFIG = '/etc/minions/mcp.json';
const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const registryPath = (projectId: string) => join(projectPaths(projectId).boxDir, 'agents.json');
const load = async (projectId: string): Promise<Registry> => (await readJsonIfExists<Registry>(registryPath(projectId))) ?? { agents: {} };
const tmux = (projectId: string, args: string[]) => ['exec', containerName(projectId), 'tmux', '-L', SOCKET, ...args];
export const attachArgs = (projectId: string, name: string, term = process.env.TERM ?? 'xterm-256color') =>
  ['exec', '-it', '-e', `TERM=${term}`, containerName(projectId), 'tmux', '-L', SOCKET, '-u', 'attach', '-t', `=${name}`];

// Claude Code keeps a dialog in ~/.claude/projects/<cwd, every other character as a dash>/<session id>.jsonl.
const transcript = (projectId: string, a: Agent) =>
  join(projectPaths(projectId).boxDir, 'internal', 'home', '.claude', 'projects', a.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${a.session}.jsonl`);

async function requireBox(projectId: string, runner: Runner): Promise<void> {
  if (!(await boxState(projectId, runner))?.running) throw new MinionsError('PRECONDITION', 'The box is not running.', 'Run `minions box up`.');
}

async function running(projectId: string, runner: Runner): Promise<Set<string>> {
  const r = await runner('docker', tmux(projectId, ['list-sessions', '-F', '#{session_name}']), { allowFailure: true });
  return new Set(r.code === 0 ? r.stdout.split('\n').filter(Boolean) : []);
}

export async function agentStart(projectId: string, name: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const agent = (await load(projectId)).agents[name];
  if (!agent) throw new MinionsError('NOT_FOUND', `No agent named ${name}.`, 'See `minions agent list`, or create one with `minions agent new`.');
  await requireBox(projectId, runner);
  if ((await running(projectId, runner)).has(name)) return { name, started: false, resumed: false };
  const resumed = existsSync(transcript(projectId, agent));
  await runner('docker', tmux(projectId, ['new-session', '-d', '-s', name, '-x', '200', '-y', '50', '-c', agent.cwd,
    'claude', '--mcp-config', MCP_CONFIG, resumed ? '--resume' : '--session-id', agent.session]));
  return { name, started: true, resumed };
}

export async function agentNew(projectId: string, name: string | undefined, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const reg = await load(projectId);
  let chosen = name;
  for (let n = 1; !chosen; n++) if (!reg.agents[`agent-${n}`]) chosen = `agent-${n}`;
  if (chosen === 'external') throw new MinionsError('PRECONDITION', 'The name external belongs to the external agent.', 'Start that one with `minions agent external`.');
  if (!NAME.test(chosen)) throw new MinionsError('PRECONDITION', `'${chosen}' is not a usable agent name.`, 'Use lowercase letters, digits and dashes, at most 31 characters.');
  if (reg.agents[chosen]) throw new MinionsError('CONFLICT', `An agent named ${chosen} exists already.`, 'Pick another name, or attach to it with `minions agent attach`.');
  await requireBox(projectId, runner);
  const cwd = existsSync(join(projectPaths(projectId).boxDir, 'internal', 'workspace', 'repo')) ? REPO_DIR : '/workspace';
  reg.agents[chosen] = { session: randomUUID(), cwd, created: (o.now ?? (() => new Date()))().toISOString() };
  await atomicWrite(registryPath(projectId), `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  return agentStart(projectId, chosen, o);
}

export async function agentList(projectId: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  const up = (await boxState(projectId, runner))?.running ? await running(projectId, runner) : new Set<string>();
  return Object.entries((await load(projectId)).agents).map(([name, a]) => ({ name, running: up.has(name), cwd: a.cwd, created: a.created }));
}

export async function agentStop(projectId: string, name: string, o: AgentDeps = {}) {
  const runner = o.runner ?? run;
  if (!(await load(projectId)).agents[name]) throw new MinionsError('NOT_FOUND', `No agent named ${name}.`, 'See `minions agent list`.');
  const was = (await boxState(projectId, runner))?.running ? (await running(projectId, runner)).has(name) : false;
  if (was) await runner('docker', tmux(projectId, ['kill-session', '-t', `=${name}`]));
  return { name, stopped: was };
}

/** Takes an agent off the list, stopping it first. Its dialog stays in the box and can be continued with /resume. */
export async function agentRemove(projectId: string, name: string, o: AgentDeps = {}) {
  const stopped = await agentStop(projectId, name, o);
  const reg = await load(projectId);
  delete reg.agents[name];
  await atomicWrite(registryPath(projectId), `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  return { name, removed: true, stopped: stopped.stopped };
}
