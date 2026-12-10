import { spawn } from 'node:child_process';
import type { Command } from 'commander';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { startHostBrowser } from '../box/host-browser.js';
import { readJsonIfExists } from '../core/fsutil.js';
import { emit } from '../core/output.js';
import { newLoginCode, nodeInfoPath, startNode } from './server.js';
import { installService, uninstallService } from './service.js';
import { startSyncLoop } from './sync-loop.js';

interface NodeInfo { port: number; pid: number }

async function running(): Promise<NodeInfo | null> {
  const info = await readJsonIfExists<NodeInfo>(nodeInfoPath()).catch(() => undefined);
  if (!info) return null;
  try { process.kill(info.pid, 0); return info; } catch { return null; }
}

export function register(program: Command): void {
  const node = program.command('node')
    .description('The node of this machine: the web UI on 127.0.0.1, agent terminals and the regular data syncs (docs/design/boxes.md)');

  node.command('start')
    .description('Run the node in the foreground until it is stopped (Ctrl-C)')
    .option('--port <port>', 'port on 127.0.0.1 (default 7717)')
    .action(action(async (o: { port?: string }) => {
      requireMode('host');
      const other = await running();
      if (other) throw new MinionsError('CONFLICT', `The node already runs (pid ${other.pid}, port ${other.port}).`, 'Open it with `minions ui`.');
      const handle = await startNode(o.port ? { port: Number(o.port) } : {});
      const stopLoop = startSyncLoop();
      const stopBrowser = startHostBrowser();
      process.stderr.write(`minions node: http://127.0.0.1:${handle.port} (sign in with \`minions ui\`)\n`);
      await new Promise<void>((resolve) => { for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => resolve()); });
      stopLoop();
      stopBrowser();
      await handle.close();
      // Open terminals and browser connections would keep the process alive.
      process.exit(0);
    }));

  node.command('status')
    .description('Say whether the node runs and on which port')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const info = await running();
      emit({ running: !!info, ...(info ?? {}) }, { json, human: () => (info ? `The node runs on http://127.0.0.1:${info.port} (pid ${info.pid}).` : 'The node does not run. Start it with `minions node start`.') });
    }));

  node.command('install')
    .description('Install and start the node as a systemd user service, with the PATH and the Claude and minions directories of this shell')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const r = await installService();
      emit(r, { json, human: () => `Installed and started ${r.unit}.\nIt starts when you log in; \`loginctl enable-linger $USER\` keeps it running without a login.` });
    }));

  node.command('uninstall')
    .description('Stop the node\'s systemd user service and remove it')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const r = await uninstallService();
      emit(r, { json, human: () => `Removed ${r.unit}.` });
    }));

  program.command('ui')
    .description('Print a one-time sign-in link to the web UI of this machine\'s node and open it in the browser')
    .option('--no-open', 'only print the link')
    .action(action(async (o: { open: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const info = await running();
      if (!info) throw new MinionsError('PRECONDITION', 'The node does not run.', 'Start it with `minions node start`.');
      const url = `http://127.0.0.1:${info.port}/#code=${await newLoginCode()}`;
      if (o.open && !json) spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
      emit({ url }, { json, human: () => `${url}\nThe link works once, for 5 minutes.` });
    }));
}
