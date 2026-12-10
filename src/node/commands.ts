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

// Commands that change what the running node knows go through the node: the CLI signs in like a browser, with a
// one-time code, for a minute.
async function nodeCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const info = await running();
  if (!info) throw new MinionsError('PRECONDITION', 'The node does not run.', 'Start it with `minions node start` or `minions node install`.');
  const base = `http://127.0.0.1:${info.port}`;
  const headers = { origin: base, 'content-type': 'application/json' };
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ code: await newLoginCode(), brief: true }) });
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  const res = await fetch(`${base}/api/${path}`, { method, headers: { ...headers, cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = await res.json() as { ok: boolean; data?: T; error?: { code: string; message: string; hint?: string } };
  if (!json.ok) throw new MinionsError((json.error?.code ?? 'INTERNAL') as never, json.error?.message ?? 'The node refused.', json.error?.hint);
  return json.data as T;
}

interface Machines {
  name: string; fingerprint: string; lan: { on: boolean; port: number }; waiting: { fingerprint: string; name: string }[];
  machines: { fingerprint: string; name: string; accepted: boolean; address: string | null; projects: Record<string, string> }[];
}
const short = (fingerprint: string) => fingerprint.slice(0, 8);

/** A paired machine by its name or the start of its fingerprint. */
export async function machineNamed(name: string): Promise<Machines['machines'][number]> {
  const found = (await nodeCall<Machines>('GET', 'machines')).machines.filter((m) => m.name === name || m.fingerprint.startsWith(name.toLowerCase()));
  if (found.length !== 1) throw new MinionsError('NOT_FOUND', found.length ? `More than one machine is called ${name}.` : `No paired machine is called ${name}.`, 'See `minions node machines`; a machine can also be named by the start of its fingerprint.');
  return found[0]!;
}
export const addRemoteProject = async (machine: string, project: string) => {
  const m = await machineNamed(machine);
  const list = (await nodeCall<{ projects: { projectId: string; name: string }[] }>('GET', `machines/${m.fingerprint}/projects`)).projects;
  const found = list.filter((p) => p.name === project || p.projectId === project);
  if (found.length !== 1) throw new MinionsError('NOT_FOUND', `${m.name} has ${found.length ? 'more than one project' : 'no project'} called ${project}.`, `Its projects: ${list.map((p) => p.name).join(', ') || 'none'}.`);
  await nodeCall('POST', `machines/${m.fingerprint}/projects`, { projectId: found[0]!.projectId });
  return { machine: m.name, project: found[0]!.name, projectId: found[0]!.projectId };
};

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

  node.command('lan [state]')
    .description('Let other machines of the network connect to this node (`on`), stop that (`off`), or show the setting. A machine that connects still needs a pairing')
    .action(action(async (state: string | undefined, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (state !== undefined && state !== 'on' && state !== 'off') throw new MinionsError('PRECONDITION', `'${state}' is neither on nor off.`);
      if (state) await nodeCall('POST', 'machines/lan', { on: state === 'on' });
      const m = await nodeCall<Machines>('GET', 'machines');
      emit({ lan: m.lan }, { json, human: () => (m.lan.on ? `Other machines can connect to this node on port ${m.lan.port}. Each one needs a pairing: its code is typed here.` : 'Other machines cannot connect to this node.') });
    }));

  node.command('machines')
    .description('List this machine, the machines it is paired with and those that wait for their code to be typed here')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const m = await nodeCall<Machines>('GET', 'machines');
      emit(m, {
        json,
        human: () => [`This machine: ${m.name} (${short(m.fingerprint)}). Other machines ${m.lan.on ? `can connect on port ${m.lan.port}` : 'cannot connect (`minions node lan on`)'}.`,
          ...m.machines.map((x) => `  ${x.name} (${short(x.fingerprint)})${x.address ? `  ${x.address}  projects shown here: ${Object.values(x.projects).join(', ') || 'none'}` : ''}${x.accepted ? '  may use this machine\'s projects' : ''}`),
          ...(m.waiting.length ? [`Waiting for a code to be typed here (\`minions node accept <code>\`): ${m.waiting.map((w) => w.name).join(', ')}`] : [])].join('\n'),
      });
    }));

  node.command('pair <address>')
    .description('Pair with the node of another machine (host or host:port): prints a code to type on that machine and waits until it is typed')
    .action(action(async (address: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const started = await nodeCall<{ id: string; token: string }>('POST', 'machines/pair', { address });
      if (!json) process.stderr.write(`Type this code on ${address} (in its web UI under Machines, or \`minions node accept ${started.token}\`):\n\n    ${started.token}\n\nIt works once, for 10 minutes. Waiting...\n`);
      else process.stderr.write(`${JSON.stringify({ token: started.token })}\n`);
      for (;;) {
        const r = await nodeCall<{ paired: boolean; name?: string; fingerprint?: string }>('POST', `machines/pair/${started.id}`, {});
        if (r.paired) {
          const projects = (await nodeCall<{ projects: { name: string }[] }>('GET', `machines/${r.fingerprint}/projects`)).projects.map((p) => p.name);
          emit({ ...r, projects }, { json, human: () => `Paired with ${r.name}. Its projects: ${projects.join(', ') || 'none'}.\nShow one here with \`minions project add <project> --machine ${r.name}\`.` });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }));

  node.command('accept <code>')
    .description('Type the code another machine shows: that machine may then use this machine\'s projects')
    .action(action(async (code: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const r = await nodeCall<{ name: string; fingerprint: string }>('POST', 'machines/accept', { token: code });
      emit(r, { json, human: () => `${r.name} (${short(r.fingerprint)}) is paired and may use this machine's projects. Take that back with \`minions node unpair ${r.name}\`.` });
    }));

  node.command('unpair <machine>')
    .description('Forget a paired machine, by its name or the start of its fingerprint: it can no longer use this machine\'s projects, and its projects are no longer shown here')
    .action(action(async (machine: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const m = await machineNamed(machine);
      await nodeCall('POST', `machines/${m.fingerprint}/remove`, {});
      emit({ removed: m.name, fingerprint: m.fingerprint }, { json, human: () => `${m.name} is no longer paired.` });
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
