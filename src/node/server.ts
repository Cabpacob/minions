// The node (docs/design/boxes.md, stage 4): one process per machine that serves the web UI and its API on
// 127.0.0.1, bridges agent terminals and runs the data syncs. No model runs here.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { agentList, agentNew, agentRemove, agentRename, agentStart, agentStop, playwrightEnabled, setPlaywright } from '../box/agents.js';
import { boxDown, boxUp } from '../box/box.js';
import { externalRunning, externalStart, externalStop, externalTitle } from '../box/external.js';
import { MAX_FILE_BODY, saveUpload } from '../box/files.js';
import { chromeProfile, hostBrowserEnabled, hostBrowserToken, setHostBrowser, setHostBrowserToken } from '../box/host-browser.js';
import { saveBox } from '../box/save.js';
import { MinionsError } from '../core/errors.js';
import { atomicWrite, exists, readJsonIfExists, sha256 } from '../core/fsutil.js';
import { hostRoot, packageRoot, projectPaths } from '../core/paths.js';
import { publish, publishDiff, publishPlan } from '../data/publish.js';
import { dataStatus } from '../data/sync.js';
import { loadRegistry } from '../host/registry.js';
import { projectAdd, projectList, projectNew, TEMPLATES } from '../project/project.js';
import { startLan, type Lan } from './lan.js';
import { attachTerminal, type TerminalTarget } from './terminal.js';

export const nodeDir = () => join(hostRoot(), 'node');
export const nodeInfoPath = () => join(nodeDir(), 'node.json');
const codesDir = () => join(nodeDir(), 'codes');
const CODE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 90 * 24 * 3600_000;
const sessionsPath = () => join(nodeDir(), 'sessions.json');
const COOKIE = 'minions_session';
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const STATUS: Record<string, number> = { NOT_FOUND: 404, CONFLICT: 409, PRECONDITION: 412, POLICY_DENIED: 403, AUTH_REQUIRED: 401, INVALID_CONFIG: 400 };
const JSON_HEAD = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const BEAT_MS = 2000;

export interface NodeHandle { port: number; server: Server; lan: Lan; close(): Promise<void> }
export interface NodeOptions { port?: number; webDir?: string; attach?: typeof attachTerminal; lanDir?: string; beatMs?: number }

/** A one-time sign-in code for the browser: a file only this user can write, read once by the node. */
export async function newLoginCode(): Promise<string> {
  const code = randomBytes(24).toString('base64url');
  await mkdir(codesDir(), { recursive: true, mode: 0o700 });
  await writeFile(join(codesDir(), code), '', { mode: 0o600 });
  return code;
}

async function takeLoginCode(code: unknown): Promise<boolean> {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(code)) return false;
  const file = join(codesDir(), code);
  const st = await stat(file).catch(() => null);
  if (!st) return false;
  // Whoever removes the file has the code: of two requests with it at the same moment, one is too late.
  if (!(await unlink(file).then(() => true, () => false))) return false;
  return Date.now() - st.mtimeMs < CODE_TTL_MS;
}

const cookieOf = (req: IncomingMessage) => /(?:^|;\s*)minions_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];

async function body(req: IncomingMessage, max = 65536): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > max) throw new MinionsError('PRECONDITION', 'The request is too large.');
  }
  if (!text) return {};
  try { return JSON.parse(text) as Record<string, unknown>; } catch { throw new MinionsError('INVALID_CONFIG', 'The request is not JSON.'); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function repoPathOf(projectId: string): Promise<string> {
  const projects = (await loadRegistry()).projects;
  if (!UUID.test(projectId) || !Object.hasOwn(projects, projectId)) throw new MinionsError('NOT_FOUND', 'No such project on this machine.');
  return projects[projectId]!.repoPath;
}
/** The address of a request, or null when it is none: such a request gets no answer. */
export function addressOf(req: IncomingMessage): URL | null {
  try { return new URL(req.url ?? '/', 'http://node'); } catch { return null; }
}

async function projects() {
  return Promise.all((await projectList()).map(async (p) => ({
    ...p,
    external: await externalRunning(p.projectId).catch(() => false),
    externalTitle: await externalTitle(p.projectId).catch(() => undefined),
    hostBrowser: await hostBrowserEnabled(p.projectId).catch(() => false),
    playwright: await playwrightEnabled(p.projectId).catch(() => true),
    agents: await agentList(p.projectId).catch(() => []),
    data: (await exists(projectPaths(p.projectId).dataGitDir)),
  })));
}

const chromeState = async () => ({ token: !!(await hostBrowserToken()), profile: await chromeProfile() });

// The owner's Chrome is this machine's alone: its switch for a project and the extension's token are asked of this
// node directly and are not among what another machine may ask.
async function chromeApi(method: string, path: string[], req: IncomingMessage): Promise<unknown> {
  if (method !== 'POST' || path.length > 2) throw new MinionsError('NOT_FOUND', 'No such address.');
  const b = await body(req);
  if (path[1] === undefined) await setHostBrowserToken(typeof b.token === 'string' ? b.token : null);
  else {
    await repoPathOf(path[1]);
    await setHostBrowser(path[1], b.on === true);
  }
  return chromeState();
}

// One change at a time per project: a box that is being built is not started a second time.
const queues = new Map<string, Promise<unknown>>();
function queued<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(projectId) ?? Promise.resolve()).catch(() => undefined).then(fn);
  queues.set(projectId, next);
  return next;
}

async function api(method: string, path: string[], req: IncomingMessage): Promise<unknown> {
  if (method === 'GET' && path.length === 1 && path[0] === 'projects') return { projects: await projects(), templates: TEMPLATES, home: process.env.HOME ?? '' };
  if (method === 'POST' && path[0] === 'projects' && path[1] === 'new') {
    const b = await body(req);
    return projectNew({
      name: String(b.name ?? ''), parent: String(b.parent ?? ''), template: String(b.template ?? 'base'), public: b.public === true,
      ...(typeof b.owner === 'string' && b.owner ? { owner: b.owner } : {}), approve: async () => b.approved === true,
    });
  }
  if (method === 'POST' && path[0] === 'projects' && path[1] === 'add') {
    const b = await body(req);
    return projectAdd({ target: String(b.target ?? ''), parent: String(b.parent ?? '') });
  }
  const [, id, what, name, verb] = path;
  if (path[0] !== 'projects' || !id) throw new MinionsError('NOT_FOUND', 'No such address.');
  const repoPath = await repoPathOf(id);
  if (method === 'GET' && what === 'status') return dataStatus(id);
  if (what === 'publish') {
    const q = new URL(req.url ?? '/', 'http://node').searchParams;
    if (method === 'GET' && name === 'diff') return { text: await publishDiff(id, { base: q.get('base') || null, source: q.get('source') ?? '', path: q.get('path') ?? '' }) };
    if (method === 'GET' && !name) {
      // The review is of the box as it is now, not as of its last save.
      await queued(id, () => saveBox(id, repoPath, { push: false })).catch(() => undefined);
      return publishPlan(id, repoPath, q.get('branch') ? { branch: q.get('branch')! } : {});
    }
    if (method === 'POST' && !name) {
      const b = await body(req);
      const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
      return queued(id, () => publish(id, repoPath, { branch: String(b.branch ?? ''), base: typeof b.base === 'string' ? b.base : null, source: String(b.source ?? ''), paths: list(b.paths), notSecret: list(b.notSecret), message: String(b.message ?? '') }));
    }
  }
  if (method !== 'POST') throw new MinionsError('NOT_FOUND', 'No such address.');
  if (what === 'box' && name === 'up') return queued(id, () => boxUp(id, repoPath));
  if (what === 'box' && name === 'rebuild') return queued(id, () => boxUp(id, repoPath, { rebuild: true }));
  if (what === 'box' && name === 'down') return queued(id, () => boxDown(id));
  if (what === 'sync') return queued(id, () => saveBox(id, repoPath));
  if (what === 'playwright' && !name) {
    await setPlaywright(id, (await body(req)).on === true);
    return { playwright: await playwrightEnabled(id) };
  }
  if (what === 'external' && name === 'start') return externalStart(id, repoPath);
  if (what === 'external' && name === 'stop') return externalStop(id);
  if (what === 'agents' && !name) return agentNew(id, String((await body(req)).name ?? '') || undefined);
  if (what === 'agents' && name && verb === 'start') return agentStart(id, name);
  if (what === 'agents' && name && verb === 'stop') return agentStop(id, name);
  if (what === 'agents' && name && verb === 'remove') return agentRemove(id, name);
  if (what === 'agents' && name && verb === 'rename') return agentRename(id, name, String((await body(req)).to ?? ''));
  if (what === 'agents' && name && verb === 'files') {
    const b = await body(req, MAX_FILE_BODY);
    return saveUpload(id, repoPath, name, String(b.name ?? ''), Buffer.from(String(b.data ?? ''), 'base64'));
  }
  throw new MinionsError('NOT_FOUND', 'No such address.');
}

export async function startNode(o: NodeOptions = {}): Promise<NodeHandle> {
  const webDir = o.webDir ?? join(packageRoot(), 'dist', 'web');
  const attach = o.attach ?? attachTerminal;
  // Signed-in browsers by the hash of their cookie, with the time each sign-in ends: kept in a file, so that a
  // restart of the node signs nobody out.
  const sessions = new Map(Object.entries((await readJsonIfExists<Record<string, number>>(sessionsPath()).catch(() => undefined)) ?? {}));
  const signedIn = (req: IncomingMessage) => (sessions.get(sha256(cookieOf(req) ?? '')) ?? 0) > Date.now();
  let port = o.port ?? 7717;
  const hosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = () => new Set([...hosts()].map((h) => `http://${h}`));
  const send = (res: ServerResponse, status: number, value: unknown) => {
    if (!res.headersSent) res.writeHead(status, JSON_HEAD);
    res.end(JSON.stringify(value));
  };
  // A page of another site cannot reach the node: the Host must be ours (no DNS rebinding), a change must come from
  // our own origin, and everything but the static page needs the session cookie.
  const allowed = (req: IncomingMessage, change: boolean) =>
    hosts().has(req.headers.host ?? '') && (!change || origins().has(req.headers.origin ?? '')) && signedIn(req);

  const fail = (res: ServerResponse, e: unknown) => {
    const err = e instanceof MinionsError ? e : new MinionsError('INTERNAL', (e as Error).message);
    send(res, Object.hasOwn(STATUS, err.code) ? STATUS[err.code]! : 500, { ok: false, error: { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) } });
  };
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ noServer: true });
  const terminal = (ws: import('ws').WebSocket, q: URLSearchParams) => {
    const target: TerminalTarget = { projectId: q.get('project') ?? '', agent: q.get('agent') ?? '', cols: Number(q.get('cols')) || 120, rows: Number(q.get('rows')) || 40 };
    void repoPathOf(target.projectId).then((repoPath) => attach(ws, target, repoPath)).catch((e: Error) => { ws.send(`\r\n${e.message}\r\n`); ws.close(); });
  };
  const lan = await startLan({ api, body, wss, terminal, ...(o.lanDir ? { dir: o.lanDir } : {}), respond: async (res, run) => { try { send(res, 200, { ok: true, data: await run() }); } catch (e) { fail(res, e); } } });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://node');
      const method = req.method ?? 'GET';
      if (!hosts().has(req.headers.host ?? '')) return send(res, 403, { ok: false, error: { code: 'POLICY_DENIED', message: 'Unknown host.' } });
      if (url.pathname === '/api/login' && method === 'POST') {
        const input = await body(req);
        if (!origins().has(req.headers.origin ?? '') || !(await takeLoginCode(input.code))) {
          return send(res, 401, { ok: false, error: { code: 'AUTH_REQUIRED', message: 'This sign-in link is used up or too old.', hint: 'Run `minions ui` for a new one.' } });
        }
        const session = randomBytes(32).toString('base64url');
        for (const [hash, until] of sessions) if (until < Date.now()) sessions.delete(hash);
        // A command of the CLI signs in for one minute and is not remembered.
        const ttl = input.brief === true ? 60_000 : SESSION_TTL_MS;
        sessions.set(sha256(session), Date.now() + ttl);
        if (ttl === SESSION_TTL_MS) await atomicWrite(sessionsPath(), JSON.stringify(Object.fromEntries([...sessions].filter(([, until]) => until - Date.now() > 60_000))), { mode: 0o600 });
        res.setHeader('set-cookie', `${COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ttl / 1000}`);
        return send(res, 200, { ok: true });
      }
      if (url.pathname.startsWith('/api/')) {
        if (!allowed(req, method !== 'GET')) return send(res, 401, { ok: false, error: { code: 'AUTH_REQUIRED', message: 'Not signed in.', hint: 'Run `minions ui` and open the link it prints.' } });
        const path = url.pathname.split('/').filter(Boolean).slice(1);
        // An answer that takes long starts with spaces, one now and then: Firefox drops a request that stays silent
        // for five seconds after a network change, and a container that starts is one. The status is then 200
        // whatever follows; `ok` says how it went.
        const beat = setInterval(() => { if (!res.headersSent) res.writeHead(200, JSON_HEAD); res.write(' '); }, o.beatMs ?? BEAT_MS);
        try {
          if (path[0] === 'machines' || path[0] === 'peers') return send(res, 200, { ok: true, data: await lan.api(method, path, req) });
          if (path[0] === 'chrome') return send(res, 200, { ok: true, data: await chromeApi(method, path, req) });
          const data = await api(method, path, req);
          // The list also has the projects of other machines that were added here, and says when a machine waits to be paired.
          if (method === 'GET' && path.length === 1 && path[0] === 'projects') Object.assign(data as object, { projects: [...(data as { projects: unknown[] }).projects, ...await lan.projects()], waiting: lan.waiting(), chrome: await chromeState() });
          return send(res, 200, { ok: true, data });
        } finally {
          clearInterval(beat);
        }
      }
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[A-Za-z0-9._-]+$/.test(file) || !TYPES[extname(file)]) return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'No such page.' } });
      const data = await readFile(join(webDir, file)).catch(() => null);
      if (!data) return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'No such page.' } });
      res.writeHead(200, { 'content-type': TYPES[extname(file)]!, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*" });
      res.end(data);
    } catch (e) {
      fail(res, e);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = addressOf(req);
    if (url?.pathname !== '/api/term' || !allowed(req, true)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // A frame that is not WebSocket ends that terminal, not the node.
      ws.on('error', () => ws.terminate());
      const peer = url.searchParams.get('peer');
      if (peer) lan.terminal(ws, peer, url.searchParams); else terminal(ws, url.searchParams);
    });
  });

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const address = server.address();
  if (address && typeof address === 'object') port = address.port;
  await mkdir(nodeDir(), { recursive: true, mode: 0o700 });
  for (const stale of await readdir(codesDir()).catch(() => [] as string[])) await rm(join(codesDir(), stale), { force: true });
  await writeFile(nodeInfoPath(), `${JSON.stringify({ port, pid: process.pid })}\n`, { mode: 0o600 });
  return {
    port, server, lan,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await lan.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(nodeInfoPath(), { force: true });
    },
  };
}
