// The owner's Chrome for the agents of a box (docs/design/boxes.md, "Host browser"). `playwright-mcp --extension`
// inside the box asks for the connect page of the Playwright extension; the node opens that page, and no other, in
// the owner's Chrome and carries one local port to the relay inside the box. Only for a project the owner allowed.
import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { exists } from '../core/fsutil.js';
import { hostRoot, projectPaths } from '../core/paths.js';
import { loadRegistry } from '../host/registry.js';
import { boxState, containerName } from './box.js';
import { stampedRepo } from './config.js';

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

/** A path as the box names it, to the file it is on this machine; null when that is not inside the box. */
export type PathMap = (boxPath: string, mustExist: boolean) => Promise<string | null>;

// The folders of a box as its container mounts them (src/box/box.ts), the project's own path for its clone first.
export function boxPaths(boxDir: string, repo?: string): PathMap {
  const mounts: [string, string][] = [...(repo ? [[repo, 'internal/workspace/repo'] as [string, string]] : []),
    ['/workspace', 'internal/workspace'], ['/home/agent', 'internal/home'], ['/tmp', 'internal/tmp']];
  return async (boxPath, mustExist) => {
    if (typeof boxPath !== 'string' || !boxPath.startsWith('/') || boxPath.includes('\0')) return null;
    const clean = posix.normalize(boxPath);
    const mount = mounts.find(([at]) => clean === at || clean.startsWith(`${at}/`));
    const inside = await realpath(join(boxDir, 'internal')).catch(() => null);
    if (!mount || !inside) return null;
    const here = join(boxDir, mount[1], clean.slice(mount[0].length));
    // A link inside the box may lead out of it: what counts is where the path really ends. A folder that is yet to
    // be made is judged by the nearest one above it that exists.
    for (let probe = here; ; probe = dirname(probe)) {
      const real = await realpath(probe).catch(() => null);
      if (real === null) { if (mustExist || dirname(probe) === probe) return null; continue; }
      return real === inside || real.startsWith(`${inside}/`) ? join(real, relative(probe, here)) : null;
    }
  };
}

export type Guarded = { text: string } | { reply: string };
const COMMANDS = new Set(['chrome.tabs.create', 'chrome.tabs.remove', 'chrome.debugger.attach', 'chrome.debugger.sendCommand']);

/**
 * What the box's relay may ask of the extension. Chrome takes a file to upload, a folder for downloads and a
 * `file:` address from its own machine, by path: an agent could name any file of the owner. So each such path is
 * read as a path of the box and replaced by the file it is here; a path that does not lead into the box, and a
 * command that is not one of the relay's, is answered with an error instead of being passed on.
 */
export async function guardCommand(text: string, map: PathMap): Promise<Guarded> {
  let message: { id?: unknown; method?: unknown; params?: unknown };
  try { message = JSON.parse(text) as typeof message; } catch { return { reply: JSON.stringify({ error: 'minions: not a command.' }) }; }
  const refuse = (why: string): Guarded => ({ reply: JSON.stringify({ id: message?.id, error: `minions: ${why}` }) });
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') return refuse('not a command.');
  // A relay speaks in calls of the extension API, with a DevTools command inside one of them; an older one sends the
  // DevTools command itself.
  let cdp: { method: string; params: Record<string, unknown> } | null = null;
  const args = Array.isArray(message.params) ? message.params as unknown[] : [];
  const object = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
  if (message.method === 'chrome.debugger.sendCommand') cdp = { method: String(args[1] ?? ''), params: object(args[2]) };
  else if (message.method === 'chrome.tabs.create') cdp = { method: 'Target.createTarget', params: object(args[0]) };
  else if (/^[A-Z][A-Za-z]*\.[A-Za-z]+$/.test(message.method)) cdp = { method: message.method, params: object(message.params) };
  else if (!COMMANDS.has(message.method)) return refuse(`${message.method} is not a command a box may send to the owner's Chrome.`);
  if (!cdp) return { text };

  let changed = false;
  const file = async (v: unknown, mustExist: boolean): Promise<string | null> => (typeof v === 'string' ? map(v, mustExist) : null);
  const p = cdp.params;
  const lists: Record<string, unknown>[] = cdp.method === 'Input.dispatchDragEvent' ? [object(p.data)] : [p];
  for (const holder of lists) {
    if (!Array.isArray(holder.files)) continue;
    const here: string[] = [];
    for (const f of holder.files) {
      const mapped = await file(f, true);
      if (mapped === null) return refuse(`${String(f)} is not a file of this box. The owner's Chrome takes a file to upload from the box only: put it under /workspace, /tmp or your home folder and name it by its path here.`);
      here.push(mapped);
    }
    holder.files = here;
    changed = true;
  }
  if (typeof p.downloadPath === 'string') {
    const mapped = await file(p.downloadPath, false);
    if (mapped === null) return refuse(`${p.downloadPath} is not a folder of this box: downloads of the owner's Chrome may go into the box only.`);
    p.downloadPath = mapped;
    changed = true;
  }
  if (typeof p.url === 'string' && /^\s*file:/i.test(p.url)) {
    let mapped: string | null = null;
    try { mapped = await file(fileURLToPath(p.url.trim()), true); } catch { mapped = null; }
    if (mapped === null) return refuse(`${p.url} is not a file of this box: the owner's Chrome opens local files of the box only.`);
    p.url = pathToFileURL(mapped).href;
    changed = true;
  }
  return { text: changed ? JSON.stringify(message) : text };
}

/**
 * A free port on the relay's loopback address here that, for a minute, takes the extension's WebSocket and carries
 * it to the relay inside the box. What the relay sends goes through `guard`, one message after another.
 */
export async function forward(relay: Relay, pipe: (relay: Relay) => ChildProcess, guard: (text: string) => Promise<Guarded> = async (text) => ({ text })): Promise<number> {
  const { WebSocket, WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const child = pipe(relay);
    // The connection to the relay is the pipe's two ends; the WebSocket client asks a socket for a few settings.
    const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
    const same = () => stream;
    Object.assign(stream, { setTimeout: same, setNoDelay: same, setKeepAlive: same, ref: same, unref: same });
    const host = relay.host.includes(':') ? `[${relay.host}]` : relay.host;
    const up = new WebSocket(`ws://${host}:${relay.port}${req.url ?? '/'}`, { createConnection: () => stream as never, perMessageDeflate: false });
    const drop = () => { socket.destroy(); up.terminate(); child.kill(); };
    child.on('error', drop);
    up.once('error', drop);
    // The extension is let in once the relay has taken the connection: a port that leads nowhere answers nobody.
    up.once('open', () => wss.handleUpgrade(req, socket, head, (down) => {
      const code = (c: number) => (c >= 1000 && c <= 4999 && ![1004, 1005, 1006, 1015].includes(c) ? c : 1000);
      const end = (c: number, reason: Buffer) => { for (const w of [down, up]) if (w.readyState === WebSocket.OPEN) w.close(code(c), reason.subarray(0, 120)); child.kill(); };
      let queue = Promise.resolve();
      up.on('message', (data, binary) => {
        queue = queue.then(async () => {
          if (binary) { down.send(data, { binary: true }); return; }
          const g = await guard(data.toString());
          if ('text' in g) down.send(g.text); else up.send(g.reply);
        }).catch(() => end(1011, Buffer.from('')));
      });
      down.on('message', (data, binary) => { if (up.readyState === WebSocket.OPEN) up.send(data, { binary }); });
      down.on('close', end).on('error', () => end(1011, Buffer.from('')));
      up.off('error', drop).on('close', end).on('error', () => end(1011, Buffer.from('')));
    }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, relay.host === '::1' ? '::1' : '127.0.0.1', resolve); });
  setTimeout(() => server.close(), LISTEN_MS).unref();
  return (server.address() as AddressInfo).port;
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
  const local = await (o.forward ?? (async (id, relay) => {
    const map = boxPaths(projectPaths(id).boxDir, stampedRepo((await boxState(id, o.runner ?? run).catch(() => null))?.config ?? ''));
    return forward(relay, boxPipe(id), (text) => guardCommand(text, map));
  }))(projectId, page.relay);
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
