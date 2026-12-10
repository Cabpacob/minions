// The owner's Chrome for the agents of a box (docs/design/boxes.md, "Host browser"). `playwright-mcp --extension`
// inside the box asks for the connect page of the Playwright extension; the node opens that page, and no other, in
// the owner's Chrome and carries one local port to the relay inside the box. Only for a project the owner allowed.
import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run, type Runner } from '../core/exec.js';
import { exists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { loadRegistry } from '../host/registry.js';
import { containerName } from './box.js';

// "Playwright MCP Bridge" in the Chrome Web Store.
export const EXTENSION = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const SLOT = join('internal', 'tmp', 'minions-host-browser.url');
const MAX_AGE_MS = 10_000;
const LISTEN_MS = 60_000;
const MAX_REQUEST_BYTES = 8192;
// One page for a box at a time: a box cannot fill the owner's Chrome with tabs or this node with listeners.
const APART_MS = 3000;
const served = new Map<string, number>();
const PIPE = "const s=require('net').connect(+process.argv[2],process.argv[1]);process.stdin.pipe(s);s.pipe(process.stdout);s.on('error',()=>process.exit(1));s.on('close',()=>process.exit(0))";

export interface BrowserDeps {
  runner?: Runner;
  profile?: () => Promise<string | null>;
  forward?: (projectId: string, relay: Relay) => Promise<number>;
  launch?: (profile: string, url: string, env: NodeJS.ProcessEnv) => void;
  log?: (line: string) => void;
  now?: () => number;
}

const marker = (projectId: string) => join(projectPaths(projectId).dir, 'host-browser');
export const hostBrowserEnabled = (projectId: string) => exists(marker(projectId));
export async function setHostBrowser(projectId: string, on: boolean): Promise<void> {
  if (on) await writeFile(marker(projectId), '');
  else await rm(marker(projectId), { force: true });
}

export interface Relay { host: string; port: number }

/** The connect page with its relay moved to `port`, or null when the text is not that page with a relay on loopback. */
export function connectPage(text: string, port?: number): { url: string; relay: Relay } | null {
  let url: URL, relay: URL;
  try { url = new URL(text.trim()); relay = new URL(url.searchParams.get('mcpRelayUrl') ?? ''); } catch { return null; }
  if (url.protocol !== 'chrome-extension:' || url.host !== EXTENSION || url.pathname !== '/connect.html') return null;
  if (relay.protocol !== 'ws:' || !['localhost', '127.0.0.1', '[::1]'].includes(relay.hostname) || !/^\d+$/.test(relay.port)) return null;
  const found = { host: relay.hostname.replace(/^\[|\]$/g, ''), port: Number(relay.port) };
  if (port !== undefined) {
    relay.port = String(port);
    url.searchParams.set('mcpRelayUrl', relay.toString());
  }
  return { url: url.toString(), relay: found };
}

/** A free port on the relay's loopback address here that, for a minute, carries connections to the relay inside the box. */
export function forward(relay: Relay, pipe: (relay: Relay) => ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      const child = pipe(relay);
      socket.pipe(child.stdin!).on('error', () => undefined);
      child.stdout!.pipe(socket);
      socket.on('error', () => undefined).on('close', () => child.kill());
      child.on('error', () => socket.destroy()).on('exit', () => socket.destroy());
    });
    server.once('error', reject);
    server.listen(0, relay.host === '::1' ? '::1' : '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    setTimeout(() => server.close(), LISTEN_MS).unref();
  });
}

const boxPipe = (projectId: string) => (relay: Relay) =>
  spawn('docker', ['exec', '-i', containerName(projectId), 'node', '-e', PIPE, relay.host, String(relay.port)], { stdio: ['pipe', 'pipe', 'ignore'] });

async function chromeProfile(): Promise<string | null> {
  const root = join(homedir(), '.config', 'google-chrome');
  for (const dir of await readdir(root).catch(() => [] as string[])) if (await exists(join(root, dir, 'Extensions', EXTENSION))) return dir;
  return null;
}

// A node that runs as a service may have started before the desktop session; systemd knows the session's display.
async function desktopEnv(runner: Runner): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  const r = await runner('systemctl', ['--user', 'show-environment'], { allowFailure: true, timeoutMs: 5000 }).catch(() => null);
  for (const line of r?.stdout.split('\n') ?? []) {
    const m = /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS)=(.+)$/.exec(line);
    if (m) env[m[1]!] = m[2]!;
  }
  return env;
}

function launchChrome(profile: string, url: string, env: NodeJS.ProcessEnv): void {
  spawn('google-chrome', [`--profile-directory=${profile}`, url], { stdio: 'ignore', detached: true, env }).on('error', () => undefined).unref();
}

// The request file is written by the box, so nothing about it is trusted: it is opened without following a link
// and without waiting, only a regular file is read, and only its first bytes. The one thing ever removed is that
// name itself, with unlink: a directory or a link the box puts there instead is left where it is.
async function take(projectId: string): Promise<string | null> {
  const file = join(projectPaths(projectId).boxDir, SLOT);
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    await unlink(file).catch(() => undefined);
    if (Date.now() - st.mtimeMs > MAX_AGE_MS) return null;
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(MAX_REQUEST_BYTES + 1), 0, MAX_REQUEST_BYTES + 1, 0);
    return bytesRead > MAX_REQUEST_BYTES ? null : buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

/** Serves the box's pending request, if any. The request is dropped unless the owner turned the host browser on. */
export async function serveRequest(projectId: string, o: BrowserDeps = {}): Promise<boolean> {
  const text = await take(projectId);
  if (text === null || !(await hostBrowserEnabled(projectId))) return false;
  const now = (o.now ?? Date.now)();
  if (now - (served.get(projectId) ?? 0) < APART_MS) return false;
  served.set(projectId, now);
  const log = o.log ?? ((line: string) => process.stderr.write(`minions node: host browser: ${line}\n`));
  const page = connectPage(text);
  if (!page) { log('a box asked for a page that is not the connect page of the Playwright extension; ignored.'); return false; }
  const profile = await (o.profile ?? chromeProfile)();
  if (!profile) { log('no Chrome profile here has the Playwright extension installed.'); return false; }
  const local = await (o.forward ?? ((id, relay) => forward(relay, boxPipe(id))))(projectId, page.relay);
  (o.launch ?? launchChrome)(profile, connectPage(text, local)!.url, await desktopEnv(o.runner ?? run));
  return true;
}

export function startHostBrowser(everyMs = 300): () => void {
  let projects: string[] = [];
  let tick = 0, busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      if (tick++ % 10 === 0) projects = Object.keys((await loadRegistry()).projects);
      for (const id of projects) await serveRequest(id).catch(() => false);
    })().catch(() => undefined).finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
