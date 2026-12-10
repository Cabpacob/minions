// `minions node install`: the node as a systemd user service, so it runs after a login without a terminal
// (docs/design/boxes.md, step 4.1). The unit keeps the PATH and the Claude and minions directories of the shell
// that installs it: the node starts git, gh, docker, tmux and claude.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run, type Runner } from '../core/exec.js';
import { packageRoot } from '../core/paths.js';

export const UNIT = 'minions-node.service';
const unitPath = (home: string) => join(home, '.config', 'systemd', 'user', UNIT);
const quote = (v: string) => `"${v.replace(/[\\"]/g, '\\$&')}"`;

export function unitText(o: { node: string; cli: string; env: NodeJS.ProcessEnv }): string {
  const keep = ['PATH', 'CLAUDE_CONFIG_DIR', 'MINIONS_HOME', 'SSH_AUTH_SOCK'].filter((k) => o.env[k]);
  return ['[Unit]', 'Description=minions node: web UI, agent terminals and data syncs', 'After=network-online.target', '',
    '[Service]', `ExecStart=${quote(o.node)} ${quote(o.cli)} node start`, ...keep.map((k) => `Environment=${quote(`${k}=${o.env[k]}`)}`),
    // Stopping the node leaves what it started for the owner: the external agent's tmux, a Chrome it had to launch.
    'KillMode=process', 'Restart=on-failure', 'RestartSec=5', '', '[Install]', 'WantedBy=default.target', ''].join('\n');
}

export async function installService(o: { runner?: Runner; home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const runner = o.runner ?? run;
  const file = unitPath(o.home ?? homedir());
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, unitText({ node: process.execPath, cli: join(packageRoot(), 'dist', 'cli.js'), env: o.env ?? process.env }));
  await runner('systemctl', ['--user', 'daemon-reload']);
  await runner('systemctl', ['--user', 'enable', '--now', UNIT]);
  return { unit: file };
}

export async function uninstallService(o: { runner?: Runner; home?: string } = {}) {
  const runner = o.runner ?? run;
  const file = unitPath(o.home ?? homedir());
  await runner('systemctl', ['--user', 'disable', '--now', UNIT], { allowFailure: true });
  await rm(file, { force: true });
  await runner('systemctl', ['--user', 'daemon-reload'], { allowFailure: true });
  return { unit: file };
}
