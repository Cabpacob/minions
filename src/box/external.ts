// The external agent (docs/design/boxes.md, step 2.8): Claude Code in the project root on the host, in a tmux
// session of its own, at most one per project. It runs on the owner's regular Claude login inside Claude Code's
// sandbox: no keys, no Docker socket, no git push. It reaches its box through a fixed set of minions commands, and
// it is told at its start what each of them does and what to do in which situation (templates/box/external-agent.md).
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { hostRoot, packageRoot, projectPaths, shortId } from '../core/paths.js';
import { HOST_SECRET_DIRS } from '../runtime/coordinator.js';
import { readBoxConfig } from './config.js';
import { REPO_DIR } from './seed.js';

export const EXTERNAL = 'external';
const socket = (projectId: string) => `minions-ext-${shortId(projectId)}`;
const tmux = (projectId: string, args: string[]) => ['-L', socket(projectId), ...args];
export const externalAttachArgs = (projectId: string) => tmux(projectId, ['attach', '-t', `=${EXTERNAL}`]);

// What the agent may run outside its sandbox, and without a prompt: the commands that manage its own box, through
// a `minions` at a fixed path. A PATH lookup would not do: the agent could put another program of that name first.
// `agent send` and `agent read` are how it works with the internal agents: it cannot look into the box.
export const externalCommands = (minions: string) => ['box up', 'box down', 'box status', 'box rebuild', 'box pull', 'box push',
  'box browser', 'agent list', 'agent new', 'agent new *', 'agent start *', 'agent stop *', 'agent remove *', 'agent send *', 'agent read *', 'agent guide',
  'data status', 'data sync'].map((c) => `${minions} ${c}`);

/** The `minions` of a project's external agent: the one path that leaves its sandbox. */
export const externalMinions = (projectId: string) => join(projectPaths(projectId).dir, 'bin', 'minions');

/**
 * What the external agent is told at its start and what `minions agent guide` prints: where things are, what each
 * of its commands does and what to do in which situation. `clone` is the path of the project's clone in the box.
 */
export async function externalGuide(o: { minions: string; repoPath: string; clone?: string; root?: string }): Promise<string> {
  const text = await readFile(join(o.root ?? packageRoot(), 'templates', 'box', 'external-agent.md'), 'utf8');
  const fill: Record<string, string> = { minions: o.minions, checkout: o.repoPath, clone: o.clone ?? REPO_DIR };
  return `${text.replace(/\{\{(minions|checkout|clone)\}\}/g, (_m, key: string) => fill[key]!).trim()}\n`;
}

/** The guide of this project's external agent, with the path the project gave its clone (.minions/box.json). */
export async function projectGuide(projectId: string, repoPath: string): Promise<string> {
  const clone = (await readBoxConfig(repoPath).catch(() => ({ repo: undefined }))).repo;
  return externalGuide({ minions: externalMinions(projectId), repoPath, ...(clone ? { clone } : {}) });
}

// `//path` is an absolute path in a Claude Code permission rule.
const rule = (p: string) => `/${p}`;

export function externalSettings(o: { repoPath: string; home?: string; root?: string; configDir?: string; minions: string }): Record<string, unknown> {
  const home = o.home ?? homedir();
  const root = o.root ?? hostRoot();
  const config = o.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const secrets = [...HOST_SECRET_DIRS.map((d) => join(home, d)), join(config, '.credentials.json'), join(config, '.claude.json'), root];
  const control = [join(o.repoPath, '.git', 'config'), join(o.repoPath, '.git', 'hooks')];
  const commands = externalCommands(o.minions);
  return {
    permissions: {
      allow: commands.map((c) => `Bash(${c})`),
      deny: [
        'Bash(git push *)', 'Bash(git push)', 'Bash(git * push *)', 'Bash(git * push)',
        'Bash(git -c *)', 'Bash(git config *)', 'Bash(git config)', 'Bash(git --config-env*)', 'Bash(git -C * -c *)', 'Bash(git -C * config *)',
        'Bash(git --exec-path*)', 'Bash(git --git-dir*)', 'Bash(git --work-tree*)',
        'Bash(secret-tool *)', 'Bash(secret-tool)', 'Bash(gh auth *)', 'Bash(docker *)', 'Bash(docker)',
        ...secrets.flatMap((p) => [`Read(${rule(p)})`, `Read(${rule(p)}/**)`, `Edit(${rule(p)})`, `Edit(${rule(p)}/**)`]),
        ...control.flatMap((p) => [`Edit(${rule(p)})`, `Edit(${rule(p)}/**)`]),
      ],
      blockReadsOutsideWorkingDirectories: true,
      disableBypassPermissionsMode: 'disable',
    },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      excludedCommands: commands,
      filesystem: { allowWrite: [o.repoPath], denyWrite: control, denyRead: secrets, allowRead: [dirname(o.minions)] },
      network: { allowedDomains: ['registry.npmjs.org'], allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false },
    },
  };
}

const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// The agent's `minions`. A call that is not exactly one of its commands runs inside the sandbox, which hides the
// minions data root: there the settings file is not to be seen, and the script says how the call has to be typed
// instead of failing on a file it cannot find. MINIONS_EXTERNAL_AGENT tells minions who calls (`agent send`).
const wrapper = (minions: string, settings: string, cli: string) => `#!/bin/sh
if [ ! -r ${quoted(settings)} ]; then
  printf '%s\\n' ${quoted(`minions: this call ran inside your sandbox, where minions cannot work. Type the command alone and starting with this path: nothing before it (no \`cd ... &&\`), no pipe, \`;\` or \`&&\` after it, and no backtick or $(...) anywhere in it, not even inside quotes. \`${minions} agent guide\` lists the commands that leave the sandbox.`)} >&2
  exit 126
fi
MINIONS_EXTERNAL_AGENT=1 exec ${quoted(process.execPath)} ${quoted(cli)} "$@"
`;

async function prepare(projectId: string, repoPath: string, cli: string): Promise<{ settings: string; minions: string; guide: string }> {
  const dir = projectPaths(projectId).dir;
  const settings = join(dir, 'external-settings.json');
  const guide = join(dir, 'external-guide.md');
  const minions = externalMinions(projectId);
  await mkdir(dirname(minions), { recursive: true, mode: 0o700 });
  await writeFile(minions, wrapper(minions, settings, cli));
  await chmod(minions, 0o755);
  await writeFile(settings, `${JSON.stringify(externalSettings({ repoPath, minions }), null, 2)}\n`, { mode: 0o600 });
  await writeFile(guide, await projectGuide(projectId, repoPath), { mode: 0o600 });
  return { settings, minions, guide };
}

// The guide is longer than a tmux command may be (16 KiB with all its arguments), so a shell reads it from its file.
const LAUNCH = 'exec claude --settings "$1" --setting-sources user --append-system-prompt "$(cat "$2")"';

export async function externalRunning(projectId: string, runner: Runner = run): Promise<boolean> {
  return (await runner('tmux', tmux(projectId, ['has-session', '-t', `=${EXTERNAL}`]), { allowFailure: true }).catch(() => ({ code: 1 }))).code === 0;
}

export async function externalStart(projectId: string, repoPath: string, o: { runner?: Runner; cli?: string } = {}) {
  const runner = o.runner ?? run;
  if ((await runner('tmux', ['-V'], { allowFailure: true }).catch(() => ({ code: 1 }))).code !== 0) {
    throw new MinionsError('PRECONDITION', 'tmux is not installed on this machine.', 'Install it (`sudo apt install tmux`); the external agent runs in a tmux session.');
  }
  if (await externalRunning(projectId, runner)) return { name: EXTERNAL, started: false };
  const { settings, guide } = await prepare(projectId, repoPath, o.cli ?? join(packageRoot(), 'dist', 'cli.js'));
  // --setting-sources user: settings files inside the repository, which internal agents can change, are not read.
  // The same tmux settings as inside a box, instead of the owner's own: no status line, wheel scrolling.
  await runner('tmux', tmux(projectId, ['-f', join(packageRoot(), 'docker', 'box', 'tmux.conf'), 'new-session', '-d', '-s', EXTERNAL, '-x', '200', '-y', '50', '-c', repoPath,
    'sh', '-c', LAUNCH, 'minions-external', settings, guide]));
  return { name: EXTERNAL, started: true };
}

export async function externalStop(projectId: string, o: { runner?: Runner } = {}) {
  const runner = o.runner ?? run;
  const was = await externalRunning(projectId, runner);
  if (was) await runner('tmux', tmux(projectId, ['kill-session', '-t', `=${EXTERNAL}`]));
  return { name: EXTERNAL, stopped: was };
}
