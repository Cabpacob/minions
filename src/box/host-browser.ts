// The owner's Chrome for the agents of a box (docs/design/boxes.md, "Host browser"). `playwright-mcp --extension`
// inside the box asks for the connect page of the Playwright extension; the node opens that page, and no other, in
// the owner's Chrome and carries one local port to the relay inside the box. Only for a project the owner allowed.
import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { exists } from '../core/fsutil.js';
import { hostRoot, projectPaths } from '../core/paths.js';
import { loadRegistry } from '../host/registry.js';
import { containerName } from './box.js';

// "Playwright MCP Bridge" in the Chrome Web Store.
export const EXTENSION = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const SLOT = join('internal', 'tmp', 'minions-host-browser.url');
// What the node did with the box's last request, for the agent to read: a call that does not connect says little.
const STATUS = join('internal', 'tmp', 'minions-host-browser.status');
// The box's MCP server gets this in place of the extension's token (docker/box/mcp.json); the token itself stays here.
export const TOKEN_PLACEHOLDER = 'host';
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
  token?: () => Promise<string | null>;
  forward?: (projectId: string, relay: Relay) => Promise<number>;
  launch?: (profile: string, url: string, env: NodeJS.ProcessEnv) => void;
  log?: (line: string) => void;
  now?: () => number;
}

const marker = (projectId: string) => join(projectPaths(projectId).dir, 'host-browser');
export const hostBrowserEnabled = (projectId: string) => exists(marker(projectId));
export async function setHostBrowser(projectId: string, on: boolean): Promise<void> {
  if (on) {
    await mkdir(projectPaths(projectId).dir, { recursive: true, mode: 0o700 });
    await writeFile(marker(projectId), '');
  } else await rm(marker(projectId), { force: true });
}

// The token the Playwright extension shows ("PLAYWRIGHT_MCP_EXTENSION_TOKEN"): with it the extension connects
// without asking. One per machine, since it belongs to the extension in the owner's Chrome.
const tokenFile = () => join(hostRoot(), 'host-browser-token');
export async function hostBrowserToken(): Promise<string | null> {
  return (await readFile(tokenFile(), 'utf8').catch(() => '')).trim() || null;
}
export async function setHostBrowserToken(token: string | null): Promise<void> {
  const value = (token ?? '').trim().replace(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=/, '');
  if (!value) { await rm(tokenFile(), { force: true }); return; }
  if (!/^[A-Za-z0-9._~+/=-]{8,512}$/.test(value)) throw new MinionsError('PRECONDITION', 'That does not look like the token of the Playwright extension.', 'Copy it from the extension\'s page in Chrome (the value after PLAYWRIGHT_MCP_EXTENSION_TOKEN=).');
  await mkdir(hostRoot(), { recursive: true, mode: 0o700 });
  await writeFile(tokenFile(), `${value}\n`, { mode: 0o600 });
  await chmod(tokenFile(), 0o600);
}

export interface Relay { host: string; port: number }

/**
 * The connect page with its relay moved to `port`, or null when the text is not that page with a relay on loopback.
 * With a port the page also gets this machine's token; a box that has none of its own sent the placeholder, which
 * never reaches Chrome.
 */
export function connectPage(text: string, port?: number, token?: string | null): { url: string; relay: Relay } | null {
  let url: URL, relay: URL;
  try { url = new URL(text.trim()); relay = new URL(url.searchParams.get('mcpRelayUrl') ?? ''); } catch { return null; }
  if (url.protocol !== 'chrome-extension:' || url.host !== EXTENSION || url.pathname !== '/connect.html') return null;
  if (relay.protocol !== 'ws:' || !['localhost', '127.0.0.1', '[::1]'].includes(relay.hostname) || !/^\d+$/.test(relay.port)) return null;
  const found = { host: relay.hostname.replace(/^\[|\]$/g, ''), port: Number(relay.port) };
  if (port !== undefined) {
    relay.port = String(port);
    url.searchParams.set('mcpRelayUrl', relay.toString());
    if (token) url.searchParams.set('token', token);
    else if (url.searchParams.get('token') === TOKEN_PLACEHOLDER) url.searchParams.delete('token');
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

/** The Chrome profile of this machine that has the Playwright extension, by its folder name. */
export async function chromeProfile(): Promise<string | null> {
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

// The answer is a file in the box's /tmp, whose name the box may have taken for something else: that name is
// removed and made anew, never followed or written through.
async function tell(projectId: string, line: string): Promise<void> {
  const file = join(projectPaths(projectId).boxDir, STATUS);
  await unlink(file).catch(() => undefined);
  const fh = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644).catch(() => null);
  if (!fh) return;
  try { await fh.writeFile(`${new Date().toISOString()} ${line}\n`); } finally { await fh.close(); }
}

/**
 * Serves the box's pending request, if any. The request is dropped unless the owner turned the host browser on;
 * either way the box is told what became of it.
 */
export async function serveRequest(projectId: string, o: BrowserDeps = {}): Promise<boolean> {
  const text = await take(projectId);
  if (text === null) return false;
  const now = (o.now ?? Date.now)();
  if (now - (served.get(projectId) ?? 0) < APART_MS) return false;
  served.set(projectId, now);
  if (!(await hostBrowserEnabled(projectId))) {
    await tell(projectId, 'off: the owner has not allowed this project to use their Chrome. They allow it on their machine: the Chrome switch of the project in the minions web page, or `minions box browser on` in the project folder. Nothing else needs to be set up.');
    return false;
  }
  const log = o.log ?? ((line: string) => process.stderr.write(`minions node: host browser: ${line}\n`));
  const page = connectPage(text);
  if (!page) {
    log('a box asked for a page that is not the connect page of the Playwright extension; ignored.');
    await tell(projectId, 'refused: the request was not the connect page of the Playwright extension.');
    return false;
  }
  const profile = await (o.profile ?? chromeProfile)();
  if (!profile) {
    log('no Chrome profile here has the Playwright extension installed.');
    await tell(projectId, 'no extension: no Chrome profile on the owner\'s machine has the "Playwright MCP Bridge" extension installed. The owner installs it from the Chrome Web Store.');
    return false;
  }
  const token = await (o.token ?? hostBrowserToken)();
  const local = await (o.forward ?? ((id, relay) => forward(relay, boxPipe(id))))(projectId, page.relay);
  const target = connectPage(text, local, token)!;
  (o.launch ?? launchChrome)(profile, target.url, await desktopEnv(o.runner ?? run));
  await tell(projectId, new URL(target.url).searchParams.has('token')
    ? 'opened: the connect page was opened in the owner\'s Chrome with the extension\'s token; it connects by itself.'
    : 'opened, waiting for the owner: the connect page was opened in the owner\'s Chrome, and no token of the extension is saved on their machine, so they must allow the connection in that Chrome window. To connect without asking they save the token once (`minions box browser token`, or the Chrome switch in the minions web page).');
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
