// The minions team inside a box (docs/design/boxes.md, step 2.6): the coordinator and the headless workers of the
// runtime this project came from, for long unattended work on a code project. Off unless the owner turns it on.
// The team works in a clone of its own inside the box; what it lands on the base branch is brought into the
// project's clone before every save, and travels on from there like any other commit.
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { atomicWrite, exists, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths, shortId } from '../core/paths.js';
import { boxState, containerName } from './box.js';
import { REPO_DIR } from './seed.js';

export const COORDINATOR = 'coordinator';
/** The dispatcher's log as a terminal that only shows: which worker started on what, and how it ended. */
export const WORKERS = 'workers';
const HOME = '/home/agent';
const ROOT = `${HOME}/.local/share/minions`;
const SETUP_TIMEOUT_MS = 10 * 60_000;

export interface TeamDeps { runner?: Runner }
interface Team { on: boolean; id: string }

const marker = (projectId: string) => join(projectPaths(projectId).boxDir, 'team.json');
const tokenFile = (projectId: string) => join(projectPaths(projectId).secretsDir, 'claude-headless-token');
const home = (projectId: string) => join(projectPaths(projectId).boxDir, 'internal', 'home');
const load = async (projectId: string): Promise<Team | null> => (await readJsonIfExists<Team>(marker(projectId)).catch(() => undefined)) ?? null;
/** Whether the owner turned the team on for this project. */
export const teamOn = async (projectId: string): Promise<boolean> => (await load(projectId))?.on === true;

// The team's own places inside the box, for the project id its runtime gave the clone.
const places = (id: string) => {
  const project = `${ROOT}/projects/${id}`;
  return { shim: `${project}/host/bin/minions`, workspace: `${project}/host/workspace`, repo: `${project}/host/workspace/repo`, state: `${project}/host/state`, socket: `minions-${shortId(id)}` };
};

function inBox(projectId: string, runner: Runner, script: string, o: { input?: string; allowFailure?: boolean } = {}) {
  return runner('docker', ['exec', ...(o.input === undefined ? [] : ['-i']), '-w', REPO_DIR, containerName(projectId), 'sh', '-c', script],
    { timeoutMs: SETUP_TIMEOUT_MS, ...(o.input === undefined ? {} : { input: o.input }), ...(o.allowFailure ? { allowFailure: true } : {}) });
}

async function requireBox(projectId: string, runner: Runner): Promise<void> {
  if (!(await boxState(projectId, runner))?.running) throw new MinionsError('PRECONDITION', 'The box is not running.', 'Run `minions box up`.');
}

/** Keeps the token for the team's workers on the host; a box gets it when its team is turned on. */
export async function saveTeamToken(projectId: string, token: string): Promise<void> {
  const t = token.trim();
  if (!/^sk-ant-(oat01|api03)-\S{20,}$/.test(t)) throw new MinionsError('PRECONDITION', 'That is not a token of `claude setup-token`.', 'Run `claude setup-token` and give what it prints (it starts with sk-ant-oat01-).');
  await mkdir(projectPaths(projectId).secretsDir, { recursive: true, mode: 0o700 });
  await writeFile(tokenFile(projectId), `${t}\n`, { mode: 0o600 });
  await chmod(tokenFile(projectId), 0o600);
}

// Claude Code asks whether it may work in a folder it sees for the first time; inside a box the answer is yes.
async function trust(projectId: string, dirs: string[]): Promise<void> {
  const file = join(home(projectId), '.claude.json');
  const config = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as { projects?: Record<string, Record<string, unknown>> };
  config.projects ??= {};
  for (const dir of dirs) config.projects[dir] = { ...config.projects[dir], hasTrustDialogAccepted: true };
  await atomicWrite(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

async function start(projectId: string, runner: Runner): Promise<Team> {
  // Writes the runtime's files, clones the project for the team and puts the workers' token where they read it.
  await inBox(projectId, runner, 'minions start --no-attach --json');
  const registry = await readJsonIfExists<{ projects: Record<string, { repoPath: string }> }>(join(home(projectId), '.local', 'share', 'minions', 'registry.json'));
  const id = Object.entries(registry?.projects ?? {}).find(([, p]) => p.repoPath === REPO_DIR)?.[0];
  if (!id) throw new MinionsError('INTERNAL', 'The team\'s runtime did not register the project inside the box.');
  const at = places(id);
  await trust(projectId, [at.repo, at.workspace, at.state]);
  await inBox(projectId, runner, `"${at.shim}" coordinator sync --start-detached --json`);
  const team = { on: true, id };
  await atomicWrite(marker(projectId), `${JSON.stringify(team, null, 2)}\n`, { mode: 0o600 });
  return team;
}

/** Turns the team on: sets its runtime up inside the box on first use, then starts the coordinator. */
export async function teamEnable(projectId: string, o: TeamDeps = {}) {
  const runner = o.runner ?? run;
  await requireBox(projectId, runner);
  const first = !(await exists(join(home(projectId), '.local', 'share', 'minions', 'registry.json')));
  const token = await readFile(tokenFile(projectId), 'utf8').catch(() => '');
  if (first && !token) throw new MinionsError('PRECONDITION', 'The team\'s workers need a token of their own.', 'Run `claude setup-token` on this machine, then `minions box team on` in a terminal and paste it; it is kept on the host and handed to the box.');
  if (first) {
    // `--private` keeps the team's settings out of the project's repository.
    await inBox(projectId, runner, 'minions init --mode independent --private --yes --json');
    // The box is the sandbox; the coordinator plans and delegates, which a cheaper model does well.
    await inBox(projectId, runner, 'minions settings set coordinator.sandbox false --yes --no-restart --json && minions settings set models.coordinator sonnet --no-restart --json');
  }
  if (token) await inBox(projectId, runner, 'minions auth set login --headless-token --stdin --yes --json', { input: token });
  const team = await start(projectId, runner);
  return { on: true, first, coordinator: places(team.id).repo };
}

/** Stops the coordinator and the workers' dispatcher; the team's clone, backlog and notes stay in the box. */
export async function teamDisable(projectId: string, o: TeamDeps = {}) {
  const was = await teamStop(projectId, o);
  await rm(marker(projectId), { force: true });
  return { on: false, stopped: was.stopped };
}

export async function teamRunning(projectId: string, runner: Runner = run): Promise<boolean> {
  const team = await load(projectId);
  if (!team?.on) return false;
  return (await runner('docker', ['exec', containerName(projectId), 'tmux', '-L', places(team.id).socket, 'has-session', '-t', COORDINATOR], { allowFailure: true, timeoutMs: 20_000 }).catch(() => ({ code: 1 }))).code === 0;
}

/** Starts the coordinator when the team is on and it does not run (after the box came up again). */
export async function teamStart(projectId: string, o: TeamDeps = {}) {
  const runner = o.runner ?? run;
  if (!(await teamOn(projectId))) throw new MinionsError('PRECONDITION', 'The team is not turned on for this project.', 'Turn it on with `minions box team on`.');
  await requireBox(projectId, runner);
  if (await teamRunning(projectId, runner)) return { name: COORDINATOR, started: false };
  await start(projectId, runner);
  return { name: COORDINATOR, started: true };
}

export async function teamStop(projectId: string, o: TeamDeps = {}) {
  const runner = o.runner ?? run;
  const was = (await boxState(projectId, runner))?.running ? await teamRunning(projectId, runner) : false;
  if (was) await inBox(projectId, runner, 'minions down --json', { allowFailure: true });
  return { name: COORDINATOR, stopped: was };
}

/** `docker` arguments for a terminal on the coordinator, or on the workers' log (which takes no input). */
export async function teamAttachArgs(projectId: string, name: string, term = process.env.TERM ?? 'xterm-256color'): Promise<string[]> {
  const team = await load(projectId);
  if (!team?.on) throw new MinionsError('PRECONDITION', 'The team is not turned on for this project.', 'Turn it on with `minions box team on`.');
  const at = places(team.id);
  const box = ['exec', '-it', '-e', `TERM=${term}`, containerName(projectId)];
  return name === WORKERS ? [...box, 'tail', '-n', '200', '-F', `${at.state}/logs/dispatcher.log`] : [...box, 'tmux', '-L', at.socket, '-u', 'attach', '-t', `=${COORDINATOR}`];
}

/** Brings what the team landed on the base branch into the project's clone, when that is a plain fast-forward. */
export async function teamPull(projectId: string, o: TeamDeps = {}): Promise<boolean> {
  const runner = o.runner ?? run;
  if (!(await teamOn(projectId))) return false;
  return (await inBox(projectId, runner, 'minions pull --json', { allowFailure: true }).catch(() => ({ code: 1 }))).code === 0;
}
