import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { boxPaths, connectPage, EXTENSION, forward, guardCommand, hostBrowserToken, serveRequest, setHostBrowser, setHostBrowserToken, TOKEN_PLACEHOLDER, type Relay } from '../../src/box/host-browser.js';
import { projectPaths } from '../../src/core/paths.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const page = (relay = 'ws://localhost:41234/extension/abc', id = EXTENSION, path = 'connect.html') =>
  `chrome-extension://${id}/${path}?mcpRelayUrl=${encodeURIComponent(relay)}&client=${encodeURIComponent('{"name":"claude"}')}&token=tok-123`;

let home: string, slot: string, status: string;
let token: string | null;
const told = () => readFileSync(status, 'utf8');
let launched: { profile: string; url: string }[], forwarded: [string, Relay][];
// One clock for the whole file, only ever forward: the node serves a box at most once in a few seconds, and it
// remembers the last time across tests.
let clock = Date.now();
const serve = (profile: string | null = 'Profile 3') => serveRequest(ID, {
  now: () => (clock += 10_000),
  runner: async () => ({ code: 0, stdout: 'DISPLAY=:7\n', stderr: '' }),
  profile: async () => profile,
  token: async () => token,
  forward: async (id, relay) => { forwarded.push([id, relay]); return 50001; },
  launch: (p, url, env) => { launched.push({ profile: p, url }); expect(env.DISPLAY).toBe(':7'); },
  log: () => undefined,
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-browser-'));
  process.env.MINIONS_HOME = home;
  const tmp = join(projectPaths(ID).boxDir, 'internal', 'tmp');
  mkdirSync(tmp, { recursive: true });
  slot = join(tmp, 'minions-host-browser.url');
  status = join(tmp, 'minions-host-browser.status');
  token = null;
  launched = [];
  forwarded = [];
  clock += 120_000;
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('connectPage', () => {
  it('takes the connect page of the Playwright extension with a relay on this machine', () => {
    expect(connectPage(page())?.relay).toEqual({ host: 'localhost', port: 41234 });
    expect(connectPage(`${page('ws://127.0.0.1:9/x')}\n`)?.relay).toEqual({ host: '127.0.0.1', port: 9 });
    expect(connectPage(page('ws://[::1]:9/x'))?.relay).toEqual({ host: '::1', port: 9 });
  });

  it('refuses every other page', () => {
    for (const text of ['', 'https://example.com/', 'file:///etc/passwd', page('ws://localhost:41234/x', 'a'.repeat(32)),
      page('ws://localhost:41234/x', EXTENSION, 'options.html'), page('ws://example.com:41234/x'), page('wss://localhost:41234/x'),
      page('ws://localhost/x'), page('http://localhost:41234/x'), `chrome-extension://${EXTENSION}/connect.html`]) {
      expect(connectPage(text), text).toBeNull();
    }
  });

  it('moves the relay to another port and keeps the rest', () => {
    const moved = new URL(connectPage(page(), 50001)!.url);
    expect(moved.searchParams.get('mcpRelayUrl')).toBe('ws://localhost:50001/extension/abc');
    expect(moved.searchParams.get('token')).toBe('tok-123');
    expect(moved.searchParams.get('client')).toBe('{"name":"claude"}');
    expect(new URL(connectPage(page('ws://[::1]:9/extension/abc'), 50001)!.url).searchParams.get('mcpRelayUrl')).toBe('ws://[::1]:50001/extension/abc');
  });

  it('puts this machine\'s token into the page, and never the placeholder a box sends in its place', () => {
    const fromBox = page().replace('token=tok-123', `token=${TOKEN_PLACEHOLDER}`);
    const tokenOf = (text: string, saved: string | null) => new URL(connectPage(text, 50001, saved)!.url).searchParams.get('token');
    expect(tokenOf(fromBox, 'saved-here-456')).toBe('saved-here-456');
    expect(tokenOf(fromBox, null)).toBeNull();
    // A box that holds a token of its own keeps it on a machine that has saved none.
    expect(tokenOf(page(), null)).toBe('tok-123');
    expect(tokenOf(page(), 'saved-here-456')).toBe('saved-here-456');
  });
});

describe('serveRequest', () => {
  it('opens the page in the profile with the extension, with the relay on the forwarded port', async () => {
    await setHostBrowser(ID, true);
    writeFileSync(slot, `${page()}\n`);
    expect(await serve()).toBe(true);
    expect(forwarded).toEqual([[ID, { host: 'localhost', port: 41234 }]]);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.profile).toBe('Profile 3');
    expect(new URL(launched[0]!.url).searchParams.get('mcpRelayUrl')).toBe('ws://localhost:50001/extension/abc');
    expect(existsSync(slot)).toBe(false);
  });

  it('drops the request of a project whose owner did not turn the host browser on', async () => {
    writeFileSync(slot, page());
    expect(await serve()).toBe(false);
    expect(launched).toEqual([]);
    expect(existsSync(slot)).toBe(false);
    await setHostBrowser(ID, true);
    await setHostBrowser(ID, false);
    writeFileSync(slot, page());
    expect(await serve()).toBe(false);
  });

  it('opens nothing for another page, an old request, a link or a machine without the extension', async () => {
    await setHostBrowser(ID, true);
    writeFileSync(slot, 'https://example.com/');
    expect(await serve()).toBe(false);
    writeFileSync(slot, page());
    utimesSync(slot, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(await serve()).toBe(false);
    const outside = join(home, 'outside.url');
    writeFileSync(outside, page());
    symlinkSync(outside, slot);
    expect(await serve()).toBe(false);
    expect(existsSync(outside)).toBe(true);
    rmSync(slot);
    writeFileSync(slot, page());
    expect(await serve(null)).toBe(false);
    expect(launched).toEqual([]);
    expect(forwarded).toEqual([]);
  });
});

describe('the extension\'s token', () => {
  it('is kept on this machine, for the owner alone, and taken with or without its name', async () => {
    expect(await hostBrowserToken()).toBeNull();
    // Named as the extension's page shows it; put together here so that no scanner takes it for a real one.
    await setHostBrowserToken(`  ${['PLAYWRIGHT_MCP_EXTENSION', 'TOKEN'].join('_')}=${['abcDEF', '123-_x'].join('')}\n`);
    expect(await hostBrowserToken()).toBe('abcDEF123-_x');
    expect(statSync(join(home, 'host-browser-token')).mode & 0o777).toBe(0o600);
    await expect(setHostBrowserToken('two words')).rejects.toMatchObject({ code: 'PRECONDITION' });
    expect(await hostBrowserToken()).toBe('abcDEF123-_x');
    await setHostBrowserToken(null);
    expect(await hostBrowserToken()).toBeNull();
  });

  it('goes to Chrome from here, whatever the box sent', async () => {
    await setHostBrowser(ID, true);
    token = 'saved-here-456';
    writeFileSync(slot, page().replace('token=tok-123', `token=${TOKEN_PLACEHOLDER}`));
    expect(await serve()).toBe(true);
    expect(new URL(launched[0]!.url).searchParams.get('token')).toBe('saved-here-456');
    expect(told()).toContain('opened: ');
    expect(told()).not.toContain('saved-here-456');
  });
});

describe('what the box is told', () => {
  const ask = (text = page().replace('token=tok-123', `token=${TOKEN_PLACEHOLDER}`)) => writeFileSync(slot, text);

  it('says that the owner has not allowed it, and how they do', async () => {
    ask();
    expect(await serve()).toBe(false);
    expect(told()).toMatch(/^\d{4}-\d\d-\d\dT\S+ off: .*minions box browser on/);
  });

  it('says when the owner must allow the connection in Chrome, when no profile has the extension, and when the page was another', async () => {
    await setHostBrowser(ID, true);
    ask();
    expect(await serve()).toBe(true);
    expect(new URL(launched[0]!.url).searchParams.has('token')).toBe(false);
    expect(told()).toContain('opened, waiting for the owner: ');
    ask();
    expect(await serve(null)).toBe(false);
    expect(told()).toContain('no extension: ');
    ask('https://example.com/');
    expect(await serve()).toBe(false);
    expect(told()).toContain('refused: ');
  });

  it('is written to a file of its own: a link the box left under that name is removed, not followed', async () => {
    const outside = join(home, 'outside.txt');
    writeFileSync(outside, 'kept');
    symlinkSync(outside, status);
    ask();
    expect(await serve()).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('kept');
    expect(lstatSync(status).isFile()).toBe(true);
    expect(told()).toContain('off: ');
    // A folder under that name stays as it is, and the request is still answered as before.
    rmSync(status);
    mkdirSync(status);
    writeFileSync(join(status, 'inside.txt'), 'kept');
    ask();
    expect(await serve()).toBe(false);
    expect(readFileSync(join(status, 'inside.txt'), 'utf8')).toBe('kept');
  });
});

describe('what the box puts in the place of a request', () => {
  it('is never followed or emptied: a directory stays, with everything in it', async () => {
    await setHostBrowser(ID, true);
    mkdirSync(slot);
    writeFileSync(join(slot, 'inside.txt'), 'kept');
    expect(await serve()).toBe(false);
    expect(readFileSync(join(slot, 'inside.txt'), 'utf8')).toBe('kept');
    // Nor a link to a directory outside the box.
    rmSync(slot, { recursive: true });
    const outside = join(home, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious.txt'), 'kept');
    symlinkSync(outside, slot);
    expect(await serve()).toBe(false);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('kept');
    expect(launched).toEqual([]);
  });

  it('is read only as far as a request can be long', async () => {
    await setHostBrowser(ID, true);
    writeFileSync(slot, `${page()}${' '.repeat(9000)}`);
    expect(await serve()).toBe(false);
    expect(existsSync(slot)).toBe(false);
    expect(launched).toEqual([]);
  });

  it('is served at most once in a few seconds for one box', async () => {
    await setHostBrowser(ID, true);
    let at = clock + 60_000;
    const quick = () => serveRequest(ID, { now: () => at, runner: async () => ({ code: 0, stdout: '', stderr: '' }), profile: async () => 'Default', forward: async () => 50001, launch: (p, url) => { launched.push({ profile: p, url }); }, log: () => undefined });
    writeFileSync(slot, page());
    expect(await quick()).toBe(true);
    at += 500;
    writeFileSync(slot, page());
    expect(await quick()).toBe(false);
    expect(existsSync(slot)).toBe(false);
    at += 5000;
    writeFileSync(slot, page());
    expect(await quick()).toBe(true);
    expect(launched).toHaveLength(2);
  });
});

describe('boxPaths', () => {
  let box: string, map: ReturnType<typeof boxPaths>;
  beforeEach(() => {
    box = projectPaths(ID).boxDir;
    for (const d of ['internal/workspace/repo/output', 'internal/home', 'internal/tmp']) mkdirSync(join(box, d), { recursive: true });
    writeFileSync(join(box, 'internal/workspace/repo/output/cv.pdf'), 'cv');
    writeFileSync(join(box, 'internal/tmp/t.txt'), 't');
    map = boxPaths(box, '/app');
  });

  it('reads a path of the box as the file it is on this machine', async () => {
    const real = realpathSync(box);
    expect(await map('/workspace/repo/output/cv.pdf', true)).toBe(join(real, 'internal/workspace/repo/output/cv.pdf'));
    expect(await map('/app/output/cv.pdf', true)).toBe(join(real, 'internal/workspace/repo/output/cv.pdf'));
    expect(await map('/tmp/t.txt', true)).toBe(join(real, 'internal/tmp/t.txt'));
    expect(await map('/tmp/new/folder', false)).toBe(join(real, 'internal/tmp/new/folder'));
    expect(await boxPaths(box)('/app/output/cv.pdf', true)).toBeNull();
  });

  it('knows no path outside the box, however it is written', async () => {
    writeFileSync(join(home, 'secret.txt'), 'secret');
    symlinkSync(join(home, 'secret.txt'), join(box, 'internal/tmp/link.txt'));
    symlinkSync(home, join(box, 'internal/tmp/out'));
    for (const path of ['/etc/passwd', '/home/ada/.ssh/id_ed25519', '/workspace/../etc/passwd', '/tmp/../../etc/passwd', 'tmp/t.txt', '', '/tmp/t.txt\0x',
      '/tmp/link.txt', '/tmp/out/secret.txt', '/tmp/missing.txt', '/workspacex/a', '/apparent/a']) {
      expect(await map(path, true), path).toBeNull();
    }
    // A folder that would be made through a link out of the box is none of the box either.
    expect(await map('/tmp/out/downloads', false)).toBeNull();
  });
});

describe('guardCommand', () => {
  let box: string, real: string;
  const guard = (message: unknown) => guardCommand(typeof message === 'string' ? message : JSON.stringify(message), boxPaths(box, '/app'));
  const passed = async (message: unknown) => { const g = await guard(message); return 'text' in g ? JSON.parse(g.text) as { params: unknown[] } : null; };
  const send = (method: string, params: unknown, id = 7) => ({ id, method: 'chrome.debugger.sendCommand', params: [{ tabId: 3 }, method, params] });
  beforeEach(() => {
    box = projectPaths(ID).boxDir;
    for (const d of ['internal/workspace/repo/output', 'internal/home', 'internal/tmp']) mkdirSync(join(box, d), { recursive: true });
    writeFileSync(join(box, 'internal/workspace/repo/output/cv.pdf'), 'cv');
    writeFileSync(join(box, 'internal/workspace/repo/page.html'), '<p>');
    writeFileSync(join(home, 'secret.txt'), 'secret');
    real = realpathSync(box);
  });

  it('passes what does not name a file, untouched', async () => {
    for (const message of [send('Page.navigate', { url: 'https://example.com/?next=file:///etc/passwd' }), send('Runtime.callFunctionOn', { arguments: [{ value: { files: ['/etc/passwd'], downloadPath: '/etc' } }] }),
      { id: 1, method: 'chrome.tabs.create', params: [{ url: 'https://example.com/', active: true }] }, { id: 2, method: 'chrome.tabs.remove', params: [3] }, { id: 3, method: 'chrome.debugger.attach', params: [{ tabId: 3 }, '1.3'] }]) {
      const text = JSON.stringify(message);
      expect(await guard(text), text).toEqual({ text });
    }
  });

  it('gives Chrome the box\'s file for a path of the box', async () => {
    expect((await passed(send('DOM.setFileInputFiles', { files: ['/app/output/cv.pdf'], backendNodeId: 5 })))!.params[2]).toEqual({ files: [join(real, 'internal/workspace/repo/output/cv.pdf')], backendNodeId: 5 });
    expect((await passed(send('Input.dispatchDragEvent', { type: 'drop', data: { items: [], files: ['/workspace/repo/output/cv.pdf'] } })))!.params[2]).toMatchObject({ data: { files: [join(real, 'internal/workspace/repo/output/cv.pdf')] } });
    expect((await passed(send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/downloads-1' })))!.params[2]).toEqual({ behavior: 'allow', downloadPath: join(real, 'internal/tmp/downloads-1') });
    expect((await passed({ id: 4, method: 'chrome.tabs.create', params: [{ url: 'file:///app/page.html' }] }))!.params[0]).toEqual({ url: `file://${join(real, 'internal/workspace/repo/page.html')}` });
    // An older relay sends the DevTools command itself.
    expect(await passed({ id: 5, sessionId: 's', method: 'DOM.setFileInputFiles', params: { files: ['/app/output/cv.pdf'] } })).toMatchObject({ sessionId: 's', params: { files: [join(real, 'internal/workspace/repo/output/cv.pdf')] } });
  });

  it('answers with an error, and passes nothing on, for a file of the owner\'s machine', async () => {
    const refused = async (message: unknown) => { const g = await guard(message); return 'reply' in g ? JSON.parse(g.reply) as { id: number; error: string } : null; };
    for (const files of [[join(home, 'secret.txt')], ['/etc/passwd'], ['/app/output/cv.pdf', '/etc/passwd'], ['/app/missing.pdf'], [42]]) {
      expect(await refused(send('DOM.setFileInputFiles', { files })), JSON.stringify(files)).toMatchObject({ id: 7, error: expect.stringContaining('not a file of this box') });
    }
    expect(await refused(send('Input.dispatchDragEvent', { data: { files: ['/etc/passwd'] } }))).toMatchObject({ id: 7 });
    expect(await refused(send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/home/ada/.config/autostart' }))).toMatchObject({ error: expect.stringContaining('downloads') });
    // A path under /tmp is the box's /tmp, never this machine's.
    if (home.startsWith('/tmp/')) expect((await passed(send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: join(home, 'autostart') })))!.params[2]).toMatchObject({ downloadPath: join(real, 'internal/tmp', home.slice(5), 'autostart') });
    expect(await refused(send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/etc' }))).toMatchObject({ id: 7 });
    for (const url of ['file:///etc/passwd', ' FILE:///etc/passwd', `file://${join(home, 'secret.txt')}`, 'file:///app/missing.html']) {
      expect(await refused(send('Page.navigate', { url })), url).toMatchObject({ id: 7, error: expect.stringContaining('local files of the box only') });
      expect(await refused({ id: 9, method: 'chrome.tabs.create', params: [{ url }] }), url).toMatchObject({ id: 9 });
      expect(await refused({ id: 9, method: 'Target.createTarget', params: { url } }), url).toMatchObject({ id: 9 });
    }
  });

  it('refuses what is not one of the relay\'s commands', async () => {
    for (const message of [{ id: 1, method: 'chrome.cookies.getAll', params: [{}] }, { id: 1, method: 'chrome.tabs.update', params: [3, { url: 'file:///etc/passwd' }] }, { id: 1, method: 'forwardCDPCommand', params: { method: 'DOM.setFileInputFiles', params: { files: ['/etc/passwd'] } } },
      { id: 1 }, { id: 1, method: 5 }, [1], 'no json', 'null']) {
      const g = await guard(message);
      expect('reply' in g, JSON.stringify(message)).toBe(true);
    }
  });
});

describe('forward', () => {
  let relayServer: WebSocketServer;
  afterEach(() => { relayServer?.close(); });
  // Stands in for `docker exec -i <box> node -e ...`: a process whose stdin and stdout are the connection.
  const pipe = (relay: Relay) => {
    const s = connect(relay.port, relay.host);
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdin: s, stdout: s, kill: () => s.destroy() });
    return child;
  };
  const opened = (ws: WebSocket) => new Promise<boolean>((resolve) => { ws.on('open', () => resolve(true)); ws.on('error', () => resolve(false)); });
  const next = (ws: WebSocket) => new Promise<string>((resolve) => ws.once('message', (d) => resolve(String(d))));

  it('carries the extension\'s WebSocket to the relay behind the pipe, with the relay\'s commands through the guard', async () => {
    relayServer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => relayServer.once('listening', () => resolve()));
    const target = (relayServer.address() as AddressInfo).port;
    const atRelay = new Promise<{ ws: WebSocket; path: string }>((resolve) => relayServer.once('connection', (ws, req) => resolve({ ws, path: req.url ?? '' })));
    const guard = async (text: string) => (text.includes('forbidden') ? { reply: '{"id":2,"error":"minions: no"}' } : { text: text.replace('/app/', '/host/') });
    const local = await forward({ host: '127.0.0.1', port: target }, pipe, guard);
    expect(local).not.toBe(target);
    const extension = new WebSocket(`ws://127.0.0.1:${local}/extension/abc`);
    expect(await opened(extension)).toBe(true);
    const relay = await atRelay;
    expect(relay.path).toBe('/extension/abc');
    // The relay's command reaches the extension as the guard made it; the extension's answer reaches the relay as it is.
    let got = next(extension);
    relay.ws.send('{"id":1,"files":["/app/cv.pdf"]}');
    expect(await got).toBe('{"id":1,"files":["/host/cv.pdf"]}');
    let back = next(relay.ws);
    extension.send('{"id":1,"result":{"from":"/app/x"}}');
    expect(await back).toBe('{"id":1,"result":{"from":"/app/x"}}');
    // A refused command comes back to the relay with the error, and the next one still passes, in order.
    back = next(relay.ws);
    got = next(extension);
    relay.ws.send('{"id":2,"method":"forbidden"}');
    relay.ws.send('{"id":3}');
    expect(await back).toBe('{"id":2,"error":"minions: no"}');
    expect(await got).toBe('{"id":3}');
    const closed = new Promise<number>((resolve) => relay.ws.once('close', (code) => resolve(code)));
    extension.close(1000);
    expect(await closed).toBe(1000);
  });

  it('answers nobody on a port whose relay is not there', async () => {
    relayServer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => relayServer.once('listening', () => resolve()));
    const gone = (relayServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => relayServer.close(() => resolve()));
    const local = await forward({ host: '127.0.0.1', port: gone }, pipe);
    expect(await opened(new WebSocket(`ws://127.0.0.1:${local}/extension/abc`))).toBe(false);
  });
});
