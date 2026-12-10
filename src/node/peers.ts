// Other machines (docs/design/boxes.md, "Other machines in the network"). Every node has a key and a self-signed
// certificate; the certificate's fingerprint is the machine. Two nodes become a pair when the owner types on the
// machine that holds the projects a code shown by the machine that connects. After that they talk mutual TLS and
// each accepts exactly the other's certificate.
import { createHmac, generateKeyPairSync, randomBytes, sign, timingSafeEqual, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { atomicWrite, ensureRealDir, readJsonIfExists, sha256 } from '../core/fsutil.js';
import { hostRoot } from '../core/paths.js';

export const PAIR_TTL_MS = 10 * 60_000;
export const LAN_PORT = 7718;
const MAX_PENDING = 20;
const MAX_ANSWER_CHARS = 4 * 1024 * 1024;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface Identity { key: string; cert: string; fingerprint: string; name: string }
/** A paired machine. `accepted`: its code was typed here, so it may use this machine's projects. `address`: this machine connects to it; `projects` are its projects added here, by id, with their names. */
export interface Peer { name: string; cert: string; added: string; accepted?: boolean; address?: string; projects?: Record<string, string> }
export interface NodeConfig { lan?: boolean; lanPort?: number }

/** Where a node keeps its identity and what it knows about other machines. */
export const lanDir = () => join(hostRoot(), 'node');

// --- certificate -------------------------------------------------------------------------------------------------

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const seq = (...parts: Uint8Array[]) => der(0x30, ...parts);
const ED25519 = seq(der(0x06, Buffer.from([0x2b, 0x65, 0x70])));
const commonName = (cn: string) => seq(der(0x31, seq(der(0x06, Buffer.from([0x55, 0x04, 0x03])), der(0x0c, Buffer.from(cn)))));
const pem = (label: string, data: Uint8Array) => `-----BEGIN ${label}-----\n${Buffer.from(data).toString('base64').replace(/(.{64})/g, '$1\n').trimEnd()}\n-----END ${label}-----\n`;

/** An Ed25519 key with a self-signed certificate that does not expire: nodes pin it, nobody else has to trust it. */
export function selfSigned(now = new Date()): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const serial = randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const from = new Date(now.getTime() - 86_400_000).toISOString().replace(/[-:T]|\.\d+/g, '').slice(2);
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), ED25519, commonName('minions node'),
    seq(der(0x17, Buffer.from(from)), der(0x18, Buffer.from('99991231235959Z'))), commonName('minions node'),
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const cert = seq(tbs, ED25519, der(0x03, Buffer.from([0]), sign(null, tbs, privateKey)));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: pem('CERTIFICATE', cert) };
}

export const fingerprintOf = (cert: string | Uint8Array): string => sha256(new X509Certificate(cert).raw);
export const certPem = (raw: Uint8Array): string => pem('CERTIFICATE', raw);

export async function identity(dir = lanDir()): Promise<Identity> {
  const files = { key: join(dir, 'identity', 'key.pem'), cert: join(dir, 'identity', 'cert.pem') };
  let cert = await readFile(files.cert, 'utf8').catch(() => '');
  let key = cert && await readFile(files.key, 'utf8').catch(() => '');
  if (!key) {
    ({ key, cert } = selfSigned());
    await ensureRealDir(join(dir, 'identity'));
    await atomicWrite(files.key, key, { mode: 0o600 });
    await atomicWrite(files.cert, cert, { mode: 0o600 });
  }
  return { key, cert, fingerprint: fingerprintOf(cert), name: hostname() };
}

// --- what this machine knows about others ------------------------------------------------------------------------

export const loadPeers = async (dir = lanDir()): Promise<Record<string, Peer>> => (await readJsonIfExists<{ peers: Record<string, Peer> }>(join(dir, 'peers.json')).catch(() => undefined))?.peers ?? {};
export async function savePeers(peers: Record<string, Peer>, dir = lanDir()): Promise<void> {
  await ensureRealDir(dir);
  await atomicWrite(join(dir, 'peers.json'), `${JSON.stringify({ peers }, null, 2)}\n`, { mode: 0o600 });
}
export const loadConfig = async (dir = lanDir()): Promise<NodeConfig> => (await readJsonIfExists<NodeConfig>(join(dir, 'config.json')).catch(() => undefined)) ?? {};
export async function saveConfig(config: NodeConfig, dir = lanDir()): Promise<void> {
  await ensureRealDir(dir);
  await atomicWrite(join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

// --- the code and its proofs -------------------------------------------------------------------------------------

/** 80 random bits as 16 digits and letters in groups of four; I, L, O and U are not used, and typed ones are read as 1 and 0. */
export function newToken(): string {
  let bits = BigInt(`0x${randomBytes(10).toString('hex')}`);
  let out = '';
  for (let i = 0; i < 16; i++) { out += ALPHABET[Number(bits & 31n)]; bits >>= 5n; }
  return out.replace(/(.{4})(?=.)/g, '$1-');
}
const plain = (token: string) => token.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
// Both fingerprints are part of what the code signs: a machine in the middle shows each side another certificate.
export const proof = (token: string, kind: 'pair' | 'confirm', connecting: string, holding: string) =>
  createHmac('sha256', plain(token)).update(`minions-${kind}-v1\n${connecting}\n${holding}`).digest('hex');
const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};
// A code is what `newToken` makes, and a proof is what `proof` makes: anything else is not looked at. An empty
// "code" must never count as one: a machine in the network could have sent the proof that goes with it.
const isToken = (token: string) => new RegExp(`^[${ALPHABET}]{16}$`).test(plain(token));
const isProof = (hex: string) => /^[0-9a-f]{64}$/.test(hex);

// --- talking to another node -------------------------------------------------------------------------------------

export interface Target { address: string; cert?: string }
export function hostPort(address: string): { host: string; port: number } {
  const m = /^(\[[0-9a-fA-F:]+\]|[^:\s/]+)(?::(\d+))?$/.exec(address.trim());
  if (!m) throw new MinionsError('PRECONDITION', `'${address}' is not an address.`, 'Give a host name or an IP address, with a port when it is not 7718.');
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port: m[2] ? Number(m[2]) : LAN_PORT };
}
/** TLS options for a connection to `target`: with its certificate known, no other certificate is accepted. */
export const tlsTo = (me: Identity, target: Target) => ({
  key: me.key, cert: me.cert, checkServerIdentity: () => undefined,
  ...(target.cert ? { ca: [target.cert], rejectUnauthorized: true } : { rejectUnauthorized: false }),
});

export function peerFetch(me: Identity, target: Target, method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<{ status: number; json: unknown; cert: string }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ ...hostPort(target.address), ...tlsTo(me, target), method, path, timeout: timeoutMs,
      headers: text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, (res) => {
      const raw = (res.socket as import('node:tls').TLSSocket).getPeerCertificate(true).raw;
      let data = '';
      res.setEncoding('utf8').on('data', (d: string) => {
        data += d;
        if (data.length > MAX_ANSWER_CHARS) req.destroy(new Error('the answer is too long'));
      }).on('end', () => {
        let json: unknown = null;
        try { json = JSON.parse(data); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, json, cert: raw ? pem('CERTIFICATE', raw) : '' });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out'))).on('error', (e) => reject(new MinionsError('NETWORK_RETRYABLE', `The machine at ${target.address} does not answer (${e.message}).`,
      'Check the address, that its node runs and shares on the network (`minions node lan on`), and the firewall.')));
    req.end(text);
  });
}

// --- pairing -----------------------------------------------------------------------------------------------------

interface Request { cert: string; name: string; proof: string; at: number }
interface Outgoing { address: string; token: string; cert: string; fingerprint: string; at: number }

export class Pairing {
  private readonly requests = new Map<string, Request>();
  private readonly confirms = new Map<string, { confirm: string; at: number }>();
  private readonly outgoing = new Map<string, Outgoing>();
  constructor(private readonly me: Identity, private readonly now: () => number = Date.now, private readonly dir = lanDir()) {}

  private fresh<T extends { at: number }>(map: Map<string, T>): Map<string, T> {
    for (const [k, v] of map) if (this.now() - v.at > PAIR_TTL_MS) map.delete(k);
    return map;
  }

  // On the machine that holds the projects.

  /** A machine asks to be paired. Nothing is trusted yet: the request waits for the owner to type its code here. */
  request(cert: string, name: string, proofHex: string): void {
    if (!isProof(proofHex)) throw new MinionsError('PRECONDITION', 'That is not a pairing request.');
    const requests = this.fresh(this.requests);
    const fingerprint = fingerprintOf(cert);
    requests.delete(fingerprint);
    if (requests.size >= MAX_PENDING) requests.delete(requests.keys().next().value!);
    requests.set(fingerprint, { cert, name: name.replace(/[^\w .-]/g, '').slice(0, 64) || 'unnamed', proof: proofHex, at: this.now() });
  }

  waiting(): { fingerprint: string; name: string }[] {
    return [...this.fresh(this.requests)].map(([fingerprint, r]) => ({ fingerprint, name: r.name }));
  }

  /** The owner typed a code: the request it belongs to, if there is one, becomes a paired machine. A code works once. */
  async accept(token: string): Promise<{ fingerprint: string; name: string } | null> {
    if (!isToken(token)) return null;
    for (const [fingerprint, r] of this.fresh(this.requests)) {
      if (!same(proof(token, 'pair', fingerprint, this.me.fingerprint), r.proof)) continue;
      this.requests.delete(fingerprint);
      const peers = await loadPeers(this.dir);
      peers[fingerprint] = { ...peers[fingerprint], name: r.name, cert: r.cert, added: new Date(this.now()).toISOString(), accepted: true };
      await savePeers(peers, this.dir);
      this.confirms.set(fingerprint, { confirm: proof(token, 'confirm', fingerprint, this.me.fingerprint), at: this.now() });
      return { fingerprint, name: r.name };
    }
    return null;
  }

  /** What the asking machine learns: whether its request was accepted, with the proof that the code was typed here. */
  status(fingerprint: string): { paired: boolean; confirm?: string; name: string } {
    const confirm = this.fresh(this.confirms).get(fingerprint)?.confirm;
    return { paired: !!confirm, ...(confirm ? { confirm } : {}), name: this.me.name };
  }

  // On the machine that connects.

  /** Asks the node at `address` for a pairing and returns the code to type there. */
  async start(address: string): Promise<{ id: string; token: string; address: string }> {
    const token = newToken();
    const hello = await peerFetch(this.me, { address }, 'GET', '/pair/status');
    if (hello.status !== 200 || !hello.cert) throw new MinionsError('NETWORK_RETRYABLE', `${address} does not answer like a minions node.`, 'Check the address and the port (7718 unless it was changed).');
    const fingerprint = fingerprintOf(hello.cert);
    if (fingerprint === this.me.fingerprint) throw new MinionsError('PRECONDITION', 'That address is this machine.', 'Add its projects with a folder or a GitHub repository instead.');
    // From here on only this certificate is accepted at that address.
    const sent = await peerFetch(this.me, { address, cert: hello.cert }, 'POST', '/pair/request', { name: this.me.name, proof: proof(token, 'pair', this.me.fingerprint, fingerprint) });
    if (sent.status !== 200) throw new MinionsError('NETWORK_RETRYABLE', `${address} did not take the request (HTTP ${sent.status}).`);
    const id = randomBytes(9).toString('base64url');
    this.fresh(this.outgoing).set(id, { address, token, cert: hello.cert, fingerprint, at: this.now() });
    return { id, token, address };
  }

  /** Asks whether the code was typed there. On yes, and only with the proof of it, the other machine is saved. */
  async finish(id: string): Promise<{ paired: boolean; fingerprint?: string; name?: string }> {
    const o = this.fresh(this.outgoing).get(id);
    if (!o) throw new MinionsError('NOT_FOUND', 'This pairing is over or too old.', 'Start it again.');
    const r = await peerFetch(this.me, { address: o.address, cert: o.cert }, 'GET', '/pair/status');
    const s = (r.json as { data?: { paired?: boolean; confirm?: string; name?: string } } | null)?.data ?? {};
    if (r.status !== 200 || s.paired !== true) return { paired: false };
    if (!same(String(s.confirm ?? ''), proof(o.token, 'confirm', this.me.fingerprint, o.fingerprint))) {
      this.outgoing.delete(id);
      throw new MinionsError('POLICY_DENIED', `${o.address} says it is paired but cannot prove that the code was typed there.`, 'Nothing was saved. Check which machine you typed the code on.');
    }
    this.outgoing.delete(id);
    const name = String(s.name ?? o.address).replace(/[^\w .-]/g, '').slice(0, 64) || o.address;
    const peers = await loadPeers(this.dir);
    peers[o.fingerprint] = { ...peers[o.fingerprint], name, cert: o.cert, added: new Date(this.now()).toISOString(), address: o.address, projects: peers[o.fingerprint]?.projects ?? {} };
    await savePeers(peers, this.dir);
    return { paired: true, fingerprint: o.fingerprint, name };
  }
}
