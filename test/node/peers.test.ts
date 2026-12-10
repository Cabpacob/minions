import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprintOf, hostPort, identity, loadPeers, newToken, Pairing, peerFetch, proof, selfSigned, PAIR_TTL_MS, type Identity } from '../../src/node/peers.js';

const machine = (name: string): Identity => { const c = selfSigned(); return { ...c, fingerprint: fingerprintOf(c.cert), name }; };

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'minions-peers-')); process.env.MINIONS_HOME = home; });
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('a node\'s identity', () => {
  it('is a certificate that names nobody, does not expire and differs every time', () => {
    const a = new X509Certificate(selfSigned().cert);
    expect(a.subject).toBe('CN=minions node');
    expect(a.validTo).toContain('9999');
    expect(new Date(a.validFrom).getTime()).toBeLessThan(Date.now());
    expect(a.verify(a.publicKey)).toBe(true);
    expect(fingerprintOf(selfSigned().cert)).not.toBe(fingerprintOf(selfSigned().cert));
  });

  it('is made once and kept, with a key only the owner can read', async () => {
    const first = await identity();
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect((await identity()).fingerprint).toBe(first.fingerprint);
    expect(statSync(join(home, 'node', 'identity', 'key.pem')).mode & 0o777).toBe(0o600);
  });
});

describe('TLS between nodes', () => {
  let server: Server;
  afterEach(() => { server?.close(); });

  it('accepts exactly the pinned certificate and shows the server who calls', async () => {
    const [a, b, other] = [machine('a'), machine('b'), machine('other')];
    const seen: string[] = [];
    server = createServer({ key: b.key, cert: b.cert, requestCert: true, rejectUnauthorized: false }, (req, res) => {
      seen.push(fingerprintOf((req.socket as TLSSocket).getPeerCertificate(true).raw));
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await peerFetch(a, { address, cert: b.cert }, 'GET', '/x');
    expect(r).toMatchObject({ status: 200, json: { ok: true } });
    expect(fingerprintOf(r.cert)).toBe(b.fingerprint);
    expect(seen).toEqual([a.fingerprint]);
    await expect(peerFetch(a, { address, cert: other.cert }, 'GET', '/x')).rejects.toMatchObject({ code: 'NETWORK_RETRYABLE' });
    expect(seen).toHaveLength(1);
    // Before a pairing the certificate is only looked at.
    expect(fingerprintOf((await peerFetch(a, { address }, 'GET', '/x')).cert)).toBe(b.fingerprint);
  });
});

describe('the pairing code', () => {
  it('has 80 bits in a form that can be read aloud', () => {
    expect(newToken()).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(new Set(Array.from({ length: 50 }, newToken)).size).toBe(50);
  });

  it('is read the same however it is typed', () => {
    expect(proof('ab1c-0def', 'pair', 'x', 'y')).toBe(proof(' AB1C 0DEF ', 'pair', 'x', 'y'));
    expect(proof('ABIC-ODEF', 'pair', 'x', 'y')).toBe(proof('AB1C-0DEF', 'pair', 'x', 'y'));
    expect(proof('AB1C-0DEF', 'pair', 'x', 'y')).not.toBe(proof('AB1C-0DEF', 'confirm', 'x', 'y'));
    expect(proof('AB1C-0DEF', 'pair', 'x', 'y')).not.toBe(proof('AB1C-0DEF', 'pair', 'y', 'x'));
  });
});

describe('pairing, on the machine that holds the projects', () => {
  let now: number, a: Identity, b: Identity, atB: Pairing;
  const ask = (token: string, from: Identity = a) => atB.request(from.cert, from.name, proof(token, 'pair', from.fingerprint, b.fingerprint));
  beforeEach(() => { now = Date.parse('2026-12-10T12:00:00Z'); a = machine('laptop'); b = machine('desk'); atB = new Pairing(b, () => now); });

  it('trusts a machine once its code is typed, and proves that to it', async () => {
    const token = newToken();
    ask(token);
    expect(atB.waiting()).toEqual([{ fingerprint: a.fingerprint, name: 'laptop' }]);
    expect(atB.status(a.fingerprint)).toEqual({ paired: false, name: 'desk' });
    expect(await loadPeers()).toEqual({});
    expect(await atB.accept(token.toLowerCase())).toEqual({ fingerprint: a.fingerprint, name: 'laptop' });
    expect((await loadPeers())[a.fingerprint]).toMatchObject({ name: 'laptop', cert: a.cert });
    expect(atB.status(a.fingerprint)).toEqual({ paired: true, name: 'desk', confirm: proof(token, 'confirm', a.fingerprint, b.fingerprint) });
    expect(atB.waiting()).toEqual([]);
  });

  it('refuses a wrong code, a code typed too late and a code typed twice', async () => {
    const token = newToken();
    ask(token);
    expect(await atB.accept(newToken())).toBeNull();
    now += PAIR_TTL_MS + 1;
    expect(await atB.accept(token)).toBeNull();
    ask(token);
    expect(await atB.accept(token)).not.toBeNull();
    expect(await atB.accept(token)).toBeNull();
    expect(Object.keys(await loadPeers())).toEqual([a.fingerprint]);
  });

  it('refuses a machine in the middle: its request carries a proof made for another certificate', async () => {
    const token = newToken();
    const middle = machine('middle');
    // The connecting machine saw the middle's certificate; the middle passes the proof on under its own.
    atB.request(middle.cert, 'laptop', proof(token, 'pair', a.fingerprint, middle.fingerprint));
    expect(await atB.accept(token)).toBeNull();
    // Nor does it help to pass it on for the real pair of certificates: the middle cannot present the laptop's key.
    atB.request(middle.cert, 'laptop', proof(token, 'pair', a.fingerprint, b.fingerprint));
    expect(await atB.accept(token)).toBeNull();
    expect(await loadPeers()).toEqual({});
  });

  it('never takes an empty or misshapen code, also when a machine sent the proof that goes with it', async () => {
    const rogue = machine('laptop');
    for (const code of ['', ' ', '----', 'AAAA', 'AAAA-AAAA-AAAA-AAAA-AAAA', 'UUUU-UUUU-UUUU-UUUU']) {
      atB.request(rogue.cert, 'laptop', proof(code, 'pair', rogue.fingerprint, b.fingerprint));
      expect(await atB.accept(code), JSON.stringify(code)).toBeNull();
    }
    expect(await loadPeers()).toEqual({});
  });

  it('does not look at a request whose proof is not one, and such a request stops nothing', async () => {
    const token = newToken();
    for (const bad of ['', 'x', 'é'.repeat(64), 'A'.repeat(64), '0'.repeat(63), '0'.repeat(65)]) {
      expect(() => atB.request(machine('other').cert, 'other', bad), bad).toThrow();
    }
    expect(atB.waiting()).toEqual([]);
    ask(token);
    expect(await atB.accept(token)).not.toBeNull();
  });

  it('keeps a bounded number of requests and one per machine', () => {
    for (let i = 0; i < 30; i++) ask(newToken(), machine(`m${i}`));
    expect(atB.waiting()).toHaveLength(20);
    ask(newToken());
    ask(newToken());
    expect(atB.waiting().filter((w) => w.fingerprint === a.fingerprint)).toHaveLength(1);
  });
});

describe('pairing, on the machine that connects', () => {
  let server: Server;
  afterEach(() => { server?.close(); });

  it('saves the other machine only with the proof that the code was typed there', async () => {
    const [a, b] = [machine('laptop'), machine('desk')];
    let answer: (confirmOf: (token: string) => string) => unknown = () => ({ paired: false, name: 'desk' });
    let asked = '';
    server = createServer({ key: b.key, cert: b.cert, requestCert: true, rejectUnauthorized: false }, (req, res) => {
      let text = '';
      req.on('data', (d) => { text += d; }).on('end', () => {
        if (req.url === '/pair/request') asked = (JSON.parse(text) as { proof: string }).proof;
        res.end(JSON.stringify({ ok: true, data: req.url === '/pair/status' ? answer((token) => proof(token, 'confirm', a.fingerprint, b.fingerprint)) : {} }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const atA = new Pairing(a);

    const first = await atA.start(address);
    expect(asked).toBe(proof(first.token, 'pair', a.fingerprint, b.fingerprint));
    expect(await atA.finish(first.id)).toEqual({ paired: false });
    // A node that says yes without the code: nothing is saved, and the attempt is over.
    answer = () => ({ paired: true, confirm: proof('AAAA-AAAA-AAAA-AAAA', 'confirm', a.fingerprint, b.fingerprint), name: 'desk' });
    await expect(atA.finish(first.id)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(await loadPeers()).toEqual({});
    await expect(atA.finish(first.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const second = await atA.start(address);
    answer = (confirmOf) => ({ paired: true, confirm: confirmOf(second.token), name: 'desk' });
    expect(await atA.finish(second.id)).toEqual({ paired: true, fingerprint: b.fingerprint, name: 'desk' });
    expect((await loadPeers())[b.fingerprint]).toMatchObject({ name: 'desk', cert: b.cert, address, projects: {} });
    expect((await loadPeers())[b.fingerprint]!.accepted).toBeUndefined();
  });

  it('does not pair a machine with itself', async () => {
    const a = machine('laptop');
    server = createServer({ key: a.key, cert: a.cert, requestCert: true, rejectUnauthorized: false }, (_req, res) => res.end('{"ok":true,"data":{}}'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await expect(new Pairing(a).start(`127.0.0.1:${(server.address() as AddressInfo).port}`)).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});

describe('an address', () => {
  it('is a host with an optional port', () => {
    expect(hostPort('desk.local')).toEqual({ host: 'desk.local', port: 7718 });
    expect(hostPort('192.168.1.20:9000')).toEqual({ host: '192.168.1.20', port: 9000 });
    expect(hostPort('[fe80::1]:9000')).toEqual({ host: 'fe80::1', port: 9000 });
    expect(() => hostPort('http://desk')).toThrow();
  });
});
