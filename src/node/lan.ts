// The node's side of "other machines" (docs/design/boxes.md, stage 5): a TLS listener for paired machines, the
// local API that pairs and lists them, and the proxy that lets this machine's browser work with a project of
// another machine. The browser only ever talks to its own node.
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { ClientOptions, WebSocket, WebSocketServer } from 'ws';
import { MAX_FILE_BODY } from '../box/files.js';
import { MinionsError } from '../core/errors.js';
import { certPem, fingerprintOf, hostPort, identity, lanDir, LAN_PORT, loadConfig, loadPeers, Pairing, peerFetch, saveConfig, savePeers, tlsTo, type Peer } from './peers.js';

type Api = (method: string, path: string[], req: IncomingMessage) => Promise<unknown>;
export interface LanDeps {
  api: Api;
  body: (req: IncomingMessage, max?: number) => Promise<Record<string, unknown>>;
  respond: (res: ServerResponse, run: () => Promise<unknown>) => Promise<void>;
  /** Attaches an accepted WebSocket to the terminal the query names, on this machine. */
  terminal: (ws: WebSocket, query: URLSearchParams) => void;
  wss: WebSocketServer;
  /** The node's own directory for this; tests run two nodes in one process. */
  dir?: string;
}
export interface Lan {
  api: Api;
  projects(): Promise<Record<string, unknown>[]>;
  waiting(): number;
  terminal(ws: WebSocket, fingerprint: string, query: URLSearchParams): void;
  port(): number | null;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const KNOWN = new Set(['NOT_FOUND', 'CONFLICT', 'PRECONDITION', 'POLICY_DENIED', 'AUTH_REQUIRED', 'INVALID_CONFIG', 'NETWORK_RETRYABLE', 'DOCKER_UNAVAILABLE', 'INTERNAL']);
const UNPAIRED = () => new MinionsError('AUTH_REQUIRED', 'This machine is not paired with the node.', 'Pair it first: add a project from this machine there and type the code here.');

export async function startLan(deps: LanDeps): Promise<Lan> {
  const dir = deps.dir ?? lanDir();
  const me = await identity(dir);
  const pairing = new Pairing(me, Date.now, dir);
  const { WebSocket: Client } = await import('ws');
  let server: Server | null = null;
  // The open terminals of each paired machine: they end when the machine is forgotten or the listener stops.
  const terminals = new Map<string, Set<WebSocket>>();
  const watch = (fingerprint: string, ws: WebSocket) => {
    const set = terminals.get(fingerprint) ?? new Set<WebSocket>();
    terminals.set(fingerprint, set.add(ws));
    ws.on('close', () => set.delete(ws));
  };
  const hangUp = (fingerprint?: string) => {
    for (const [fp, set] of terminals) if (fingerprint === undefined || fp === fingerprint) for (const ws of set) ws.terminate();
  };

  const caller = (req: IncomingMessage) => {
    const raw = (req.socket as TLSSocket).getPeerCertificate(true)?.raw;
    return raw ? { cert: certPem(raw), fingerprint: fingerprintOf(raw) } : null;
  };
  const accepted = async (fingerprint: string) => (await loadPeers(dir))[fingerprint]?.accepted === true;

  // What another machine may ask: a pairing, and, once its code was typed here, this machine's projects.
  async function fromPeer(req: IncomingMessage): Promise<unknown> {
    const from = caller(req);
    if (!from) throw UNPAIRED();
    const url = new URL(req.url ?? '/', 'https://node');
    const method = req.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/pair/status') return pairing.status(from.fingerprint);
    if (method === 'POST' && url.pathname === '/pair/request') {
      const b = await deps.body(req);
      pairing.request(from.cert, String(b.name ?? ''), String(b.proof ?? ''));
      return { waiting: true };
    }
    if (!(await accepted(from.fingerprint))) throw UNPAIRED();
    const path = url.pathname.split('/').filter(Boolean);
    const own = path[0] === 'api' && path[1] === 'projects' && (path.length === 2 ? method === 'GET' : UUID.test(path[2] ?? ''));
    if (!own) throw new MinionsError('NOT_FOUND', 'No such address.');
    return deps.api(method, path.slice(1), req);
  }

  async function listen(port: number): Promise<void> {
    const s = createServer({ key: me.key, cert: me.cert, requestCert: true, rejectUnauthorized: false }, (req, res) => void deps.respond(res, () => fromPeer(req)));
    s.on('upgrade', (req, socket, head) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'https://node');
        const from = caller(req);
        if (url.pathname !== '/api/term' || !from || !(await accepted(from.fingerprint))) { socket.destroy(); return; }
        deps.wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', () => ws.terminate());
          watch(from.fingerprint, ws);
          deps.terminal(ws, url.searchParams);
        });
      })().catch(() => socket.destroy());
    });
    await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(port, resolve); });
    server = s;
  }
  const unlisten = async () => {
    const s = server;
    server = null;
    hangUp();
    if (s) { s.closeAllConnections(); await new Promise<void>((resolve) => s.close(() => resolve())); }
  };
  const port = () => (server ? (server.address() as AddressInfo).port : null);

  const config = await loadConfig(dir);
  if (config.lan) await listen(config.lanPort ?? LAN_PORT).catch((e: Error) => process.stderr.write(`minions node: cannot listen for other machines: ${e.message}\n`));

  async function peer(fingerprint: string | undefined): Promise<Peer & { address: string }> {
    const p = FINGERPRINT.test(fingerprint ?? '') ? (await loadPeers(dir))[fingerprint!] : undefined;
    if (!p?.address) throw new MinionsError('NOT_FOUND', 'No such machine.', 'Add a project from it again.');
    return p as Peer & { address: string };
  }
  // The other node's answer, as if this node had given it.
  async function ask(p: Peer & { address: string }, method: string, path: string, body?: unknown, timeoutMs?: number): Promise<unknown> {
    const r = await peerFetch(me, p, method, path, body, timeoutMs);
    const j = (r.json ?? {}) as { ok?: boolean; data?: unknown; error?: { code?: string; message?: string; hint?: string } };
    if (j.ok) return j.data;
    // The other node's words are passed on; its error code only when it is one this node knows.
    const code = typeof j.error?.code === 'string' && KNOWN.has(j.error.code) ? j.error.code : 'INTERNAL';
    throw new MinionsError(code as never, String(j.error?.message ?? `${p.name} answered HTTP ${r.status}.`).slice(0, 500), typeof j.error?.hint === 'string' ? j.error.hint.slice(0, 500) : undefined);
  }

  // The projects another machine names, as far as they are well-formed: its ids and agent names end up in addresses
  // of this node, so anything that is not an id or a plain name is dropped.
  async function theirs(p: Peer & { address: string }, timeoutMs?: number): Promise<Record<string, unknown>[]> {
    const data = (await ask(p, 'GET', '/api/projects', undefined, timeoutMs)) as { projects?: unknown } | null;
    const list = Array.isArray(data?.projects) ? (data.projects as unknown[]) : [];
    return list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && UUID.test(String((x as { projectId?: unknown }).projectId)))
      .map((x) => ({ ...x, name: String(x.name ?? '').slice(0, 100), agents: (Array.isArray(x.agents) ? x.agents as { name?: unknown }[] : []).filter((g) => /^[a-z0-9][a-z0-9-]{0,30}$/.test(String(g?.name))) }));
  }

  const api: Api = async (method, path, req) => {
    const [root, a, b, c, d] = path;
    if (root === 'peers') {
      if (b !== 'projects' || !UUID.test(c ?? '')) throw new MinionsError('NOT_FOUND', 'No such address.');
      const body = method === 'GET' ? undefined : await deps.body(req, path.at(-1) === 'files' ? MAX_FILE_BODY : undefined);
      return ask(await peer(a), method, `/api/${path.slice(2).join('/')}${new URL(req.url ?? '/', 'http://node').search}`, body, 30 * 60_000);
    }
    if (method === 'GET' && !a) {
      const peers = await loadPeers(dir);
      return {
        name: me.name, fingerprint: me.fingerprint, lan: { on: !!server, port: port() ?? (await loadConfig(dir)).lanPort ?? LAN_PORT }, waiting: pairing.waiting(),
        machines: Object.entries(peers).map(([fingerprint, p]) => ({ fingerprint, name: p.name, added: p.added, accepted: !!p.accepted, address: p.address ?? null, projects: p.projects ?? {} })),
      };
    }
    if (method === 'GET' && b === 'projects' && !c) return { projects: await theirs(await peer(a)) };
    if (method !== 'POST') throw new MinionsError('NOT_FOUND', 'No such address.');
    const input = await deps.body(req);
    if (a === 'lan') {
      const cfg = await loadConfig(dir);
      await unlisten();
      if (input.on === true) await listen(cfg.lanPort ?? LAN_PORT);
      await saveConfig({ ...cfg, lan: input.on === true }, dir);
      return { on: !!server, port: port() };
    }
    if (a === 'pair' && !b) return pairing.start(String(input.address ?? ''));
    if (a === 'pair') return pairing.finish(b!);
    if (a === 'accept') {
      const r = await pairing.accept(String(input.token ?? ''));
      if (!r) throw new MinionsError('PRECONDITION', 'No machine is waiting with this code.', 'Codes work once, for 10 minutes. Start the pairing again on the other machine and type the new code.');
      return r;
    }
    const known = async () => {
      const peers = await loadPeers(dir);
      const p = FINGERPRINT.test(a ?? '') && Object.hasOwn(peers, a!) ? peers[a!] : undefined;
      if (!p) throw new MinionsError('NOT_FOUND', 'No such machine.');
      return { peers, p };
    };
    let { peers, p } = await known();
    if (b === 'remove') {
      delete peers[a!];
      hangUp(a);
    } else if (b === 'projects' && !c && p.address) {
      const id = String(input.projectId ?? '');
      const found = (await theirs(p as Peer & { address: string })).find((x) => x.projectId === id);
      if (!found) throw new MinionsError('NOT_FOUND', `${p.name} has no such project.`);
      // The other machine took its time to answer: what is saved is what is known now, not before the question.
      ({ peers, p } = await known());
      p.projects = { ...p.projects, [id]: String(found.name) };
    } else if (b === 'projects' && c && d === 'remove') delete p.projects?.[c];
    else throw new MinionsError('NOT_FOUND', 'No such address.');
    await savePeers(peers, dir);
    return { fingerprint: a, name: p.name, projects: p.projects ?? {} };
  };

  // The projects of other machines that were added here; a machine that does not answer keeps their names.
  async function projects(): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    await Promise.all(Object.entries(await loadPeers(dir)).map(async ([fingerprint, p]) => {
      const added = Object.entries(p.projects ?? {});
      if (!p.address || !added.length) return;
      let why = 'does not answer';
      const live = await theirs(p as Peer & { address: string }, 4000).catch((e: MinionsError) => { if (e.code === 'AUTH_REQUIRED') why = 'no longer accepts this machine'; return null; });
      for (const [projectId, name] of added.filter(([id]) => UUID.test(id))) {
        const found = live ? live.find((x) => x.projectId === projectId) : undefined;
        if (live && !found) why = 'no longer has this project';
        out.push({ ...(found ?? { projectId, name, path: '', box: 'unreachable', lastSync: null, syncError: why, external: false, agents: [], data: false }), peer: fingerprint, machine: p.name });
      }
    }));
    return out.sort((x, y) => String(x.name).localeCompare(String(y.name)));
  }

  // A terminal of another machine: this node is a pipe between the browser and that node.
  function terminal(ws: WebSocket, fingerprint: string, query: URLSearchParams): void {
    void peer(fingerprint).then((p) => {
      const { host, port: to } = hostPort(p.address);
      const q = new URLSearchParams(query);
      q.delete('peer');
      const up = new Client(`wss://${host.includes(':') ? `[${host}]` : host}:${to}/api/term?${q}`, tlsTo(me, p) as unknown as ClientOptions);
      const early: string[] = [];
      up.on('open', () => { for (const m of early.splice(0)) up.send(m); });
      up.on('message', (data, binary) => { if (ws.readyState === ws.OPEN) ws.send(data, { binary }); });
      up.on('close', () => ws.close()).on('error', (e) => { if (ws.readyState === ws.OPEN) ws.send(`\r\n${p.name} does not answer (${e.message}).\r\n`); ws.close(); });
      ws.on('message', (m) => { if (up.readyState === up.OPEN) up.send(String(m)); else early.push(String(m)); });
      ws.on('close', () => up.terminate());
    }).catch((e: Error) => { ws.send(`\r\n${e.message}\r\n`); ws.close(); });
  }

  return { api, projects, waiting: () => pairing.waiting().length, terminal, port, close: unlisten };
}
