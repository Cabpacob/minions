import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { newLoginCode, nodeDir, startNode, type NodeHandle } from '../../src/node/server.js';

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
