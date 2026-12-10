import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { saveRegistry } from '../../src/host/registry.js';
import { fingerprintOf, identity, peerFetch, selfSigned, tlsTo } from '../../src/node/peers.js';
import { newLoginCode, startNode, type NodeHandle } from '../../src/node/server.js';

// Two nodes in one process: `desk` holds a project and shares on the network, `laptop` connects to it.
const P = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
let home: string, desk: NodeHandle, laptop: NodeHandle, deskCookie: string, laptopCookie: string, address: string;

const base = (n: NodeHandle) => `http://127.0.0.1:${n.port}`;
async function signIn(n: NodeHandle): Promise<string> {
  const res = await fetch(`${base(n)}/api/login`, { method: 'POST', headers: { origin: base(n), 'content-type': 'application/json' }, body: JSON.stringify({ code: await newLoginCode() }) });
  return res.headers.get('set-cookie')!.split(';')[0]!;
}
async function call(n: NodeHandle, cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base(n)}/api/${path}`, { method, headers: { cookie, origin: base(n), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, ...(await res.json() as { ok: boolean; data?: any; error?: { code: string; message: string } }) };
}
const onDesk = (method: string, path: string, body?: unknown) => call(desk, deskCookie, method, path, body);
const onLaptop = (method: string, path: string, body?: unknown) => call(laptop, laptopCookie, method, path, body);

async function pair(): Promise<{ desk: string; laptop: string }> {
  const started = await onLaptop('POST', 'machines/pair', { address });
  expect(started.status).toBe(200);
  expect((await onDesk('POST', 'machines/accept', { token: started.data.token })).status).toBe(200);
  const done = await onLaptop('POST', `machines/pair/${started.data.id}`, {});
  expect(done.data).toMatchObject({ paired: true });
  return { desk: done.data.fingerprint, laptop: (await identity(join(home, 'laptop'))).fingerprint };
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'minions-lan-'));
  process.env.MINIONS_HOME = home;
  const web = join(home, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>minions</title>');
  await saveRegistry({ version: 1, projects: { [P]: { gitCommonDir: '/work/wiki/.git', repoPath: '/work/wiki', visibility: 'private' } } });
  mkdirSync(join(home, 'desk'));
  writeFileSync(join(home, 'desk', 'config.json'), JSON.stringify({ lan: true, lanPort: 0 }));
  // A terminal of the agent `stay` stays open, as a real one does; any other shows one line and ends.
  const attach = (name: string) => (async (ws: WebSocket, t: { agent: string }) => { ws.send(`${name} shows ${t.agent}`); if (t.agent !== 'stay') ws.close(); }) as never;
  desk = await startNode({ port: 0, webDir: web, lanDir: join(home, 'desk'), attach: attach('desk') });
  laptop = await startNode({ port: 0, webDir: web, lanDir: join(home, 'laptop'), attach: attach('laptop') });
  [deskCookie, laptopCookie] = [await signIn(desk), await signIn(laptop)];
  address = `127.0.0.1:${desk.lan.port()}`;
});
afterEach(async () => { await laptop.close(); await desk.close(); delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('two machines', () => {
  it('listen for others only when the owner turned that on', async () => {
    expect(laptop.lan.port()).toBeNull();
    expect((await onLaptop('GET', 'machines')).data).toMatchObject({ lan: { on: false }, machines: [], waiting: [] });
    const on = await onLaptop('POST', 'machines/lan', { on: true });
    expect(on.data.on).toBe(true);
    expect(laptop.lan.port()).toBe(on.data.port);
    expect((await onLaptop('POST', 'machines/lan', { on: false })).data).toEqual({ on: false, port: null });
    expect(laptop.lan.port()).toBeNull();
  });

  it('pair once the code of the connecting machine is typed on the machine with the projects', async () => {
    const started = await onLaptop('POST', 'machines/pair', { address });
    expect(started.data.token).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
    expect((await onLaptop('POST', `machines/pair/${started.data.id}`, {})).data).toEqual({ paired: false });
    expect((await onDesk('GET', 'projects')).data.waiting).toBe(1);
    expect((await onDesk('GET', 'machines')).data.waiting).toHaveLength(1);

    expect((await onDesk('POST', 'machines/accept', { token: 'AAAA-AAAA-AAAA-AAAA' })).status).toBe(412);
    expect((await onDesk('POST', 'machines/accept', { token: started.data.token })).status).toBe(200);
    expect((await onDesk('POST', 'machines/accept', { token: started.data.token })).status).toBe(412);
    expect((await onDesk('GET', 'projects')).data.waiting).toBe(0);

    const done = await onLaptop('POST', `machines/pair/${started.data.id}`, {});
    expect(done.data).toMatchObject({ paired: true, fingerprint: (await identity(join(home, 'desk'))).fingerprint });
    expect((await onLaptop('POST', `machines/pair/${started.data.id}`, {})).status).toBe(404);
    expect((await onDesk('GET', 'machines')).data.machines).toMatchObject([{ accepted: true, address: null }]);
    expect((await onLaptop('GET', 'machines')).data.machines).toMatchObject([{ accepted: false, address }]);
  });

  it('work with an added project of the other machine through this machine\'s node', async () => {
    const fp = await pair();
    expect((await onLaptop('GET', `machines/${fp.desk}/projects`)).data.projects).toMatchObject([{ projectId: P, name: 'wiki' }]);
    expect((await onLaptop('GET', 'projects')).data.projects.filter((p: any) => p.peer)).toEqual([]);
    expect((await onLaptop('POST', `machines/${fp.desk}/projects`, { projectId: 'no-such' })).status).toBe(404);
    expect((await onLaptop('POST', `machines/${fp.desk}/projects`, { projectId: P })).data.projects).toEqual({ [P]: 'wiki' });
    const remote = (await onLaptop('GET', 'projects')).data.projects.filter((p: any) => p.peer);
    expect(remote).toMatchObject([{ projectId: P, name: 'wiki', peer: fp.desk, agents: [] }]);

    // A request for the project goes to the other node and comes back as its answer, also a refusal.
    expect((await onLaptop('GET', `peers/${fp.desk}/projects/${P}/status`)).data).toMatchObject({ repository: null });
    const refused = await onLaptop('POST', `peers/${fp.desk}/projects/${P}/agents/ghost/stop`, {});
    expect(refused).toMatchObject({ status: 404, error: { code: 'NOT_FOUND', message: 'No agent named ghost.' } });
    expect((await onLaptop('POST', `peers/${fp.desk}/machines/accept`, { token: 'x' })).status).toBe(404);

    const shown = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${laptop.port}/api/term?peer=${fp.desk}&project=${P}&agent=agent-1&cols=80&rows=24`, { headers: { cookie: laptopCookie, origin: base(laptop) } });
      let got = '';
      ws.on('message', (m) => { got += String(m); }).on('close', () => resolve(got)).on('error', () => resolve('refused'));
    });
    expect(shown).toBe('desk shows agent-1');

    await desk.lan.close();
    expect((await onLaptop('GET', 'projects')).data.projects.filter((p: any) => p.peer)).toMatchObject([{ projectId: P, name: 'wiki', box: 'unreachable', syncError: 'does not answer' }]);
  });

  it('refuse a machine that is not paired, and one that was removed', async () => {
    const c = selfSigned();
    const stranger = { ...c, fingerprint: fingerprintOf(c.cert), name: 'stranger' };
    const deskCert = (await identity(join(home, 'desk'))).cert;
    const asStranger = (path: string) => peerFetch(stranger, { address, cert: deskCert }, 'GET', path);
    expect((await asStranger('/api/projects')).status).toBe(401);
    const opened = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`wss://${address}/api/term?project=${P}&agent=agent-1`, tlsTo(stranger, { address, cert: deskCert }) as never);
      ws.on('open', () => resolve('opened')).on('error', () => resolve('refused'));
    });
    expect(opened).toBe('refused');

    const fp = await pair();
    expect((await onLaptop('GET', `machines/${fp.desk}/projects`)).status).toBe(200);
    expect((await onLaptop('POST', `machines/${fp.desk}/projects`, { projectId: P })).status).toBe(200);
    expect((await onDesk('POST', `machines/${fp.laptop}/remove`, {})).status).toBe(200);
    expect((await onLaptop('GET', `machines/${fp.desk}/projects`)).status).toBe(401);
    expect((await onLaptop('GET', 'projects')).data.projects.filter((p: any) => p.peer)).toMatchObject([{ box: 'unreachable', syncError: 'no longer accepts this machine' }]);
  });

  it('end a machine\'s open terminals when it is forgotten, and when the other one stops listening', async () => {
    const terminal = (peer: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${laptop.port}/api/term?peer=${peer}&project=${P}&agent=stay&cols=80&rows=24`, { headers: { cookie: laptopCookie, origin: base(laptop) } });
      const shown = new Promise<string>((resolve) => ws.on('message', (m) => resolve(String(m))));
      const closed = new Promise<boolean>((resolve) => { ws.on('close', () => resolve(true)); setTimeout(() => resolve(false), 8000); });
      return { shown, closed };
    };
    let fp = await pair();
    let t = terminal(fp.desk);
    expect(await t.shown).toBe('desk shows stay');
    expect((await onDesk('POST', `machines/${fp.laptop}/remove`, {})).status).toBe(200);
    expect(await t.closed).toBe(true);

    fp = await pair();
    t = terminal(fp.desk);
    expect(await t.shown).toBe('desk shows stay');
    const off = await Promise.race([onDesk('POST', 'machines/lan', { on: false }), new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))]);
    expect(off).toMatchObject({ status: 200, data: { on: false } });
    expect(await t.closed).toBe(true);
    expect((await onDesk('GET', 'machines')).data.lan.on).toBe(false);
  });

  it('take from another machine only well-formed projects, agents and errors', async () => {
    // A machine that holds projects and answers what it likes.
    const c = selfSigned();
    const holder = { ...c, fingerprint: fingerprintOf(c.cert), name: 'holder' };
    let answer: unknown = {};
    const server = createServer({ key: holder.key, cert: holder.cert, requestCert: true, rejectUnauthorized: false }, (_req, res) => res.end(JSON.stringify(answer)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      writeFileSync(join(home, 'laptop', 'peers.json'), JSON.stringify({ peers: { [holder.fingerprint]: { name: 'holder', cert: holder.cert, added: 'x', address: `127.0.0.1:${(server.address() as AddressInfo).port}`, projects: { [P]: 'wiki' } } } }));
      answer = { ok: true, data: { projects: [
        { projectId: '../../../machines/accept#', name: 'turns a click into another request' },
        { projectId: P, name: 'wiki', box: 'running', agents: [{ name: '../../../../machines/lan#', running: true }, { name: 'agent-1', running: true }] },
        'not a project', null,
      ] } };
      const listed = (await onLaptop('GET', `machines/${holder.fingerprint}/projects`)).data.projects;
      expect(listed).toMatchObject([{ projectId: P, name: 'wiki', agents: [{ name: 'agent-1' }] }]);
      expect(listed[0].agents).toHaveLength(1);
      expect((await onLaptop('POST', `machines/${holder.fingerprint}/projects`, { projectId: '../../../machines/accept#' })).status).toBe(404);
      expect((await onLaptop('GET', 'projects')).data.projects.filter((p: any) => p.peer)).toMatchObject([{ projectId: P, agents: [{ name: 'agent-1' }] }]);

      answer = { ok: true, data: { projects: 'none of your business' } };
      expect((await onLaptop('GET', 'projects')).status).toBe(200);

      // An error whose code is the name of something every object has.
      answer = { ok: false, error: { code: 'constructor', message: 'x'.repeat(5000) } };
      const failed = await onLaptop('GET', `peers/${holder.fingerprint}/projects/${P}/status`);
      expect(failed).toMatchObject({ status: 500, error: { code: 'INTERNAL' } });
      expect(failed.error!.message.length).toBeLessThanOrEqual(500);
      expect((await onLaptop('GET', 'machines')).status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('give a paired machine the projects and nothing else of the node', async () => {
    const fp = await pair();
    const me = await identity(join(home, 'laptop'));
    const deskCert = (await identity(join(home, 'desk'))).cert;
    const ask = (method: string, path: string) => peerFetch(me, { address, cert: deskCert }, method, path, method === 'GET' ? undefined : {});
    expect((await ask('GET', '/api/projects')).status).toBe(200);
    for (const [method, path] of [['GET', '/api/machines'], ['POST', '/api/machines/accept'], ['POST', '/api/projects/new'], ['POST', '/api/projects/add'], ['POST', '/api/login'], ['GET', '/']]) {
      expect((await ask(method!, path!)).status, path).toBe(404);
    }
    // The machine with the projects did not become a user of the connecting one.
    expect((await onDesk('GET', `machines/${fp.laptop}/projects`)).status).toBe(404);
  });
});
