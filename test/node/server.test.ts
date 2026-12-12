import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { saveRegistry } from '../../src/host/registry.js';
import { newLoginCode, nodeDir, startNode, type NodeHandle } from '../../src/node/server.js';

const PROJECT = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';

let home: string, node: NodeHandle, base: string, origin: Record<string, string>;
let attached: { projectId: string; agent: string }[];

async function signIn(): Promise<string> {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { ...origin, 'content-type': 'application/json' }, body: JSON.stringify({ code: await newLoginCode() }) });
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'minions-node-'));
  process.env.MINIONS_HOME = home;
  const web = join(home, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>minions</title>');
  writeFileSync(join(web, 'app.js'), '// app');
  attached = [];
  node = await startNode({ port: 0, webDir: web, attach: async (ws, t) => { attached.push({ projectId: t.projectId, agent: t.agent }); ws.send('hello'); ws.close(); } });
  base = `http://127.0.0.1:${node.port}`;
  origin = { origin: base };
});
afterEach(async () => { await node.close(); delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('the node', () => {
  it('listens on this machine only and serves its page without a session', async () => {
    expect((node.server.address() as { address: string }).address).toBe('127.0.0.1');
    expect(await (await fetch(`${base}/`)).text()).toContain('minions');
    expect((await fetch(`${base}/app.js`)).headers.get('content-type')).toContain('javascript');
    for (const path of ['/nope.html', '/..%2Fnode.json', '/node.json']) expect((await fetch(`${base}${path}`)).status, path).toBe(404);
  });

  it('answers the API only to a signed-in browser', async () => {
    expect((await fetch(`${base}/api/projects`)).status).toBe(401);
    const cookie = await signIn();
    const res = await fetch(`${base}/api/projects`, { headers: { cookie } });
    expect(await res.json()).toMatchObject({ ok: true, data: { projects: [] } });
    expect((await fetch(`${base}/api/projects`, { headers: { cookie: 'minions_session=guess' } })).status).toBe(401);
  });

  it('keeps a browser signed in across a restart, until its sign-in ends', async () => {
    const cookie = await signIn();
    const port = node.port;
    await node.close();
    node = await startNode({ port, webDir: join(home, 'web') });
    expect((await fetch(`${base}/api/projects`, { headers: { cookie } })).status).toBe(200);
    await node.close();
    const file = join(nodeDir(), 'sessions.json');
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>;
    expect(JSON.stringify(saved)).not.toContain(cookie.split('=')[1]);
    writeFileSync(file, JSON.stringify(Object.fromEntries(Object.keys(saved).map((k) => [k, Date.now() - 1000]))));
    node = await startNode({ port, webDir: join(home, 'web') });
    expect((await fetch(`${base}/api/projects`, { headers: { cookie } })).status).toBe(401);
  });

  it('takes a sign-in code once, and not an old or a made-up one', async () => {
    const login = (code: string) => fetch(`${base}/api/login`, { method: 'POST', headers: { ...origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const code = await newLoginCode();
    expect((await login(code)).status).toBe(200);
    expect((await login(code)).status).toBe(401);
    expect((await login('A'.repeat(32))).status).toBe(401);
    const old = await newLoginCode();
    utimesSync(join(nodeDir(), 'codes', old), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    expect((await login(old)).status).toBe(401);
  });

  it('refuses another site: a foreign Host, and a change or a sign-in from a foreign origin', async () => {
    const cookie = await signIn();
    // fetch does not let a script choose the Host header; a rebinding attack arrives with a foreign one all the same.
    const status = await new Promise<number>((resolve) => request({ port: node.port, host: '127.0.0.1', path: '/api/projects', headers: { cookie, host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).end());
    expect(status).toBe(403);
    expect((await fetch(`${base}/api/projects/x/sync`, { method: 'POST', headers: { cookie, origin: 'http://evil.example' } })).status).toBe(401);
    expect((await fetch(`${base}/api/projects/x/sync`, { method: 'POST', headers: { cookie } })).status).toBe(401);
    const code = await newLoginCode();
    expect((await fetch(`${base}/api/login`, { method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ code }) })).status).toBe(401);
    expect((await fetch(`${base}/api/projects/x/sync`, { method: 'POST', headers: { cookie, ...origin } })).status).toBe(404);
  });

  it('survives a request whose address is none, and a terminal that sends something that is not WebSocket', async () => {
    // An upgrade request for `//`, which no address parser accepts: the connection ends, the node does not.
    await new Promise<void>((resolve) => {
      const s = connect(node.port, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
      s.on('close', () => resolve()).on('error', () => resolve());
    });
    expect((await fetch(`${base}/`)).status).toBe(200);

    const cookie = await signIn();
    await saveRegistry({ version: 1, projects: { [PROJECT]: { gitCommonDir: '/work/app/.git', repoPath: '/work/app', visibility: 'private' } } });
    await node.close();
    // A terminal that stays open, as a real one does.
    node = await startNode({ port: node.port, webDir: join(home, 'web'), attach: async (ws) => { ws.send('ready'); } });
    const ended = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${node.port}/api/term?project=${PROJECT}&agent=agent-1`, { headers: { cookie, origin: base } });
      let got = '';
      // A frame a browser never sends: not masked.
      ws.on('message', (m) => { got = String(m); (ws as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0x81, 0x01, 0x41])); });
      ws.on('close', () => resolve(got)).on('error', () => resolve(got));
    });
    expect(ended).toBe('ready');
    expect((await fetch(`${base}/api/machines`, { headers: { cookie } })).status).toBe(200);
  });

  it('starts a slow answer early and keeps it going, whatever its end', async () => {
    await node.close();
    node = await startNode({ port: 0, webDir: join(home, 'web'), beatMs: 20 });
    base = `http://127.0.0.1:${node.port}`;
    origin = { origin: base };
    const headers = { ...origin, cookie: await signIn(), 'content-type': 'application/json' };
    // The request's own text comes slowly, so the answer is late.
    const slowly = (path: string, text: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(`${base}${path}`, { method: 'POST', headers }, (res) => {
        let got = '';
        res.setEncoding('utf8').on('data', (d: string) => { got += d; }).on('end', () => resolve({ status: res.statusCode ?? 0, text: got }));
      });
      req.on('error', reject);
      req.write(text.slice(0, 1));
      setTimeout(() => req.end(text.slice(1)), 150);
    });
    const done = await slowly('/api/machines/lan', '{"on":false}');
    expect(done.status).toBe(200);
    expect(done.text).toMatch(/^ {2,}\{/);
    expect(JSON.parse(done.text)).toMatchObject({ ok: true, data: { on: false } });
    const refused = await slowly('/api/projects/new', '{"name":""}');
    expect(refused.status).toBe(200);
    expect(JSON.parse(refused.text)).toMatchObject({ ok: false, error: { code: 'PRECONDITION' } });
    const atOnce = await fetch(`${base}/api/projects/new`, { method: 'POST', headers, body: '{"name":""}' });
    expect(atOnce.status).toBe(412);
    expect(await atOnce.text()).toMatch(/^\{/);
  });

  it('knows a project only by an id of its own registry', async () => {
    const cookie = await signIn();
    for (const id of ['constructor', '__proto__', 'toString', '../x']) {
      expect((await fetch(`${base}/api/projects/${id}/status`, { headers: { cookie } })).status, id).toBe(404);
    }
    expect(existsSync(join(home, 'projects', 'constructor'))).toBe(false);
  });

  it('turns the owner\'s Chrome on for a project and keeps the extension\'s token, for a signed-in browser only', async () => {
    const post = (path: string, body: unknown, cookie?: string) => fetch(`${base}/api/${path}`, { method: 'POST', headers: { ...origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    const data = async (res: Promise<Response>) => ((await (await res).json()) as { data: { token: boolean; profile: string | null } }).data;
    expect((await post(`chrome/${PROJECT}`, { on: true })).status).toBe(401);
    const cookie = await signIn();
    // The list says what this machine has for Chrome; the list of a machine with projects is checked live (check-node.sh).
    expect(((await (await fetch(`${base}/api/projects`, { headers: { cookie } })).json()) as { data: { chrome: unknown } }).data.chrome).toMatchObject({ token: false });
    await saveRegistry({ version: 1, projects: { [PROJECT]: { gitCommonDir: '/work/app/.git', repoPath: '/work/app', visibility: 'private' } } });
    mkdirSync(join(home, 'projects', PROJECT), { recursive: true });
    expect(await data(post(`chrome/${PROJECT}`, { on: true }, cookie))).toMatchObject({ token: false });
    expect(existsSync(join(home, 'projects', PROJECT, 'host-browser'))).toBe(true);
    const saved = await (await post('chrome', { token: 'PLAYWRIGHT_MCP_EXTENSION_TOKEN=abcDEF123456' }, cookie)).text();
    expect(JSON.parse(saved).data).toMatchObject({ token: true });
    expect(saved).not.toContain('abcDEF123456');
    expect(readFileSync(join(home, 'host-browser-token'), 'utf8')).toBe('abcDEF123456\n');
    expect((await post('chrome', { token: 'not a token' }, cookie)).status).toBe(412);
    expect(await data(post('chrome', { token: null }, cookie))).toMatchObject({ token: false });
    await post(`chrome/${PROJECT}`, { on: false }, cookie);
    expect(existsSync(join(home, 'projects', PROJECT, 'host-browser'))).toBe(false);
    // Only a project of this machine, and nothing below it.
    expect((await post('chrome/11111111-2222-4333-8444-555555555555', { on: true }, cookie)).status).toBe(404);
    expect((await post(`chrome/${PROJECT}/x`, { on: true }, cookie)).status).toBe(404);
  });

  it('turns Playwright off and on for a project, and lists it', async () => {
    const cookie = await signIn();
    await saveRegistry({ version: 1, projects: { [PROJECT]: { gitCommonDir: '/work/app/.git', repoPath: '/work/app', visibility: 'private' } } });
    const post = async (on: boolean) => ((await (await fetch(`${base}/api/projects/${PROJECT}/playwright`, { method: 'POST', headers: { ...origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ on }) })).json()) as { data: unknown }).data;
    expect(await post(false)).toEqual({ playwright: false });
    expect(existsSync(join(home, 'projects', PROJECT, 'no-playwright'))).toBe(true);
    expect(await post(true)).toEqual({ playwright: true });
    expect(existsSync(join(home, 'projects', PROJECT, 'no-playwright'))).toBe(false);
  });

  it('takes a file for an agent as base64 in JSON, larger than other requests may be', async () => {
    const cookie = await signIn();
    const repo = join(home, 'app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    await saveRegistry({ version: 1, projects: { [PROJECT]: { gitCommonDir: join(repo, '.git'), repoPath: repo, visibility: 'private' } } });
    const data = Buffer.alloc(200_000, 7);
    const res = await fetch(`${base}/api/projects/${PROJECT}/agents/external/files`, { method: 'POST', headers: { ...origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'big.bin', data: data.toString('base64') }) });
    const path = ((await res.json()) as { data: { path: string } }).data.path;
    expect(path.startsWith(join(repo, '.git', 'minions-uploads'))).toBe(true);
    expect(readFileSync(path)).toEqual(data);
    // Other requests keep their limit.
    expect((await fetch(`${base}/api/projects/${PROJECT}/agents`, { method: 'POST', headers: { ...origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x'.repeat(100_000) }) })).status).toBe(412);
  });

  it('gives a sign-in code to one of two browsers that send it at the same moment', async () => {
    const code = await newLoginCode();
    const login = () => fetch(`${base}/api/login`, { method: 'POST', headers: { ...origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const both = await Promise.all([login(), login(), login()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401, 401]);
  });

  it('opens a terminal only for a signed-in page of its own origin', async () => {
    const open = (headers: Record<string, string>) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${node.port}/api/term?project=p1&agent=agent-1&cols=80&rows=24`, { headers });
      let got = 'closed';
      ws.on('message', (m) => { got = String(m); });
      ws.on('close', () => resolve(got));
      ws.on('error', () => resolve('refused'));
    });
    const cookie = await signIn();
    expect(await open({})).toBe('refused');
    expect(await open({ cookie, origin: 'http://evil.example' })).toBe('refused');
    expect(await open({ ...origin })).toBe('refused');
    expect(attached).toEqual([]);
    // The project is not known here, so the node says so in the terminal instead of attaching.
    expect(await open({ cookie, ...origin })).toContain('No such project');
  });
});
