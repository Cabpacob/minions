// The external agent (docs/design/boxes.md, step 2.8): Claude Code in the project root on the host, in a tmux
// session of its own, at most one per project. It runs on the owner's regular Claude login inside Claude Code's
// sandbox: no keys, no Docker socket, no git push. It reaches its box through a fixed set of minions commands.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { hostRoot, packageRoot, projectPaths, shortId } from '../core/paths.js';
import { HOST_SECRET_DIRS } from '../runtime/coordinator.js';
import { SESSIONS_FORMAT, titledSessions } from './agents.js';

export const EXTERNAL = 'external';
const socket = (projectId: string) => `minions-ext-${shortId(projectId)}`;
const tmux = (projectId: string, args: string[]) => ['-L', socket(projectId), ...args];
export const externalAttachArgs = (projectId: string) => tmux(projectId, ['attach', '-t', `=${EXTERNAL}`]);

// What the agent may run outside its sandbox, and without a prompt: the commands that manage its own box, through
// a `minions` at a fixed path. A PATH lookup would not do: the agent could put another program of that name first.
export const externalCommands = (minions: string) => ['box up', 'box down', 'box status', 'box rebuild', 'box pull', 'box push',
  'box browser', 'agent list', 'agent new', 'agent new *', 'agent start *', 'agent stop *', 'agent remove *', 'data status', 'data sync'].map((c) => `${minions} ${c}`);

const prompt = (minions: string) => [
  'You are the external agent of a minions project: you run on the host, in the project root.',
  `Internal agents work inside the project's container (its box). Manage it with \`${minions} box up|down|status|rebuild|pull|push\`,`,
  `\`${minions} agent list|new|start|stop|remove\` and \`${minions} data status|sync\`. Call it by exactly this path: only then does it run outside your sandbox.`,
  'You cannot push to a remote, reach Docker or read keys, and you do not need to: the node saves and pushes.',
  'Every box comes with two browsers for its agents, as MCP servers: `browser`, a headless Chromium inside the box, and `host-browser`, the owner\'s own Chrome through the Playwright extension.',
  `The second works only when the owner allowed it for this project: the Chrome switch of the project in the minions web page, or \`${minions} box browser on\` typed by the owner. You cannot allow it yourself; \`${minions} box browser\` shows the setting. Nothing else has to be set up or started for either browser.`,
].join(' ');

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

async function prepare(projectId: string, repoPath: string, cli: string): Promise<{ settings: string; minions: string }> {
  const dir = projectPaths(projectId).dir;
  const settings = join(dir, 'external-settings.json');
  const minions = join(dir, 'bin', 'minions');
  await mkdir(dirname(minions), { recursive: true, mode: 0o700 });
  await writeFile(minions, `#!/bin/sh\nexec '${process.execPath.replace(/'/g, `'\\''`)}' '${cli.replace(/'/g, `'\\''`)}' "$@"\n`);
  await chmod(minions, 0o755);
  await writeFile(settings, `${JSON.stringify(externalSettings({ repoPath, minions }), null, 2)}\n`, { mode: 0o600 });
  return { settings, minions };
}

export async function externalRunning(projectId: string, runner: Runner = run): Promise<boolean> {
  return (await runner('tmux', tmux(projectId, ['has-session', '-t', `=${EXTERNAL}`]), { allowFailure: true }).catch(() => ({ code: 1 }))).code === 0;
}

/** The title Claude Code gave the external agent's session, while it runs. */
export async function externalTitle(projectId: string, runner: Runner = run): Promise<string | undefined> {
  const r = await runner('tmux', tmux(projectId, ['list-sessions', '-F', SESSIONS_FORMAT]), { allowFailure: true }).catch(() => null);
  return r?.code === 0 ? titledSessions(r.stdout).get(EXTERNAL) : undefined;
}

export async function externalStart(projectId: string, repoPath: string, o: { runner?: Runner; cli?: string } = {}) {
  const runner = o.runner ?? run;
  if ((await runner('tmux', ['-V'], { allowFailure: true }).catch(() => ({ code: 1 }))).code !== 0) {
    throw new MinionsError('PRECONDITION', 'tmux is not installed on this machine.', 'Install it (`sudo apt install tmux`); the external agent runs in a tmux session.');
  }
  if (await externalRunning(projectId, runner)) return { name: EXTERNAL, started: false };
  const { settings, minions } = await prepare(projectId, repoPath, o.cli ?? join(packageRoot(), 'dist', 'cli.js'));
  // --setting-sources user: settings files inside the repository, which internal agents can change, are not read.
  // The same tmux settings as inside a box, instead of the owner's own: no status line, wheel scrolling.
  await runner('tmux', tmux(projectId, ['-f', join(packageRoot(), 'docker', 'box', 'tmux.conf'), 'new-session', '-d', '-s', EXTERNAL, '-x', '200', '-y', '50', '-c', repoPath,
    'claude', '--settings', settings, '--setting-sources', 'user', '--append-system-prompt', prompt(minions)]));
  return { name: EXTERNAL, started: true };
}

export async function externalStop(projectId: string, o: { runner?: Runner } = {}) {
  const runner = o.runner ?? run;
  const was = await externalRunning(projectId, runner);
  if (was) await runner('tmux', tmux(projectId, ['kill-session', '-t', `=${EXTERNAL}`]));
  return { name: EXTERNAL, stopped: was };
}
