// The browser part of scripts/check-ui.sh: drives the web UI of two nodes in headless Chromium and prints PASS or
// FAIL per criterion. Reads the two sign-in links, the project's name and the name of its box from the environment.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(`${process.env.PLAYWRIGHT_DIR ?? process.cwd()}/`);
const { chromium } = require('playwright');
const { DESK_URL, LAPTOP_URL, DESK_LAN, PROJECT, BOX } = process.env;

let failed = false;
const check = async (name, fn) => {
  try { if ((await fn()) === false) throw new Error('not so'); console.log(`PASS  ${name}`); } catch (e) { failed = true; console.log(`FAIL  ${name} (${String(e.message).split('\n')[0]})`); }
};
// PLAYWRIGHT_CHANNEL names a browser installed on this machine (`chrome`) to use in place of Playwright's Chromium.
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
const open = async (permissions = []) => (await browser.newContext({ viewport: { width: 1300, height: 850 }, permissions })).newPage();
// The desk's page may read the clipboard, which is how the checks below see what reached it.
const desk = await open(['clipboard-read', 'clipboard-write']), laptop = await open(), stranger = await open();
// What the desk's page sends into its terminals.
const typed = [];
desk.on('websocket', (ws) => ws.on('framesent', (frame) => typed.push(String(frame.payload))));
const names = (page) => page.locator('.project h2 span:first-child').allInnerTexts();

await check('a browser without the sign-in link is told how to sign in', async () => {
  await stranger.goto(new URL(DESK_URL).origin);
  await stranger.waitForFunction(() => document.querySelector('#notice')?.textContent?.includes('Not signed in'), null, { timeout: 10000 });
});
await check('the sign-in link opens the UI and leaves no code in the address', async () => {
  await desk.goto(DESK_URL);
  await desk.waitForSelector('.project');
  return !desk.url().includes('code=') && (await names(desk)).includes(PROJECT);
});
await check('"+ New agent" creates an agent and opens its terminal', async () => {
  await desk.getByText('+ New agent').click();
  await desk.waitForSelector('#tabs .tab.active', { timeout: 60000 });
  await desk.waitForFunction(() => (document.querySelector('.terminal-pane.active .xterm-rows')?.textContent ?? '').trim().length > 20, null, { timeout: 30000 });
  return (await desk.locator('.box .agent .name').allInnerTexts()).includes('agent-1');
});

// Copying: tmux in the box hands the terminal what was copied (OSC 52), as it does for a selection in its copy mode
// and for `tmux load-buffer -w`, the way Claude Code copies what the mouse selected.
const tmux = (args, input) => execFileSync('docker', ['exec', '-i', BOX, 'tmux', '-L', 'agents', ...args], { input, encoding: 'utf8' });
const terminal = () => tmux(['list-clients', '-F', '#{client_name}']).trim().split('\n')[0];
// With a click in the terminal first: long after the last one the page only offers what the box copies.
const copyInBox = async (text) => {
  await desk.locator('.terminal-pane.active').click({ position: { x: 300, y: 300 } });
  tmux(['load-buffer', '-w', '-t', terminal(), '-'], text);
};
const clipboard = () => desk.evaluate(() => navigator.clipboard.readText());
// Asked from here, time after time: waitForFunction takes the promise of a question like this one for a yes.
const onClipboard = async (text) => {
  for (let i = 0; i < 50; i++) {
    if ((await clipboard()) === text) return true;
    await desk.waitForTimeout(200);
  }
  return false;
};
await check('what is copied in the box reaches the clipboard of the browser', async () => {
  await desk.evaluate(() => navigator.clipboard.writeText('what the owner copied before'));
  await copyInBox('copied in the box: naïve «привет» 🙂\n  second line');
  return onClipboard('copied in the box: naïve «привет» 🙂\n  second line');
});
await check('when the browser refuses, the terminal offers the text and its button copies it', async () => {
  // The browser refuses once, as Firefox does when the last click or key is a while ago.
  await desk.evaluate(() => {
    const real = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = () => { navigator.clipboard.writeText = real; return Promise.reject(new DOMException('not now', 'NotAllowedError')); };
  });
  await copyInBox('copied a second time');
  const offer = desk.locator('.terminal-pane.active .offer');
  await offer.waitFor({ timeout: 10000 });
  const kept = (await clipboard()).startsWith('copied in the box');
  await offer.getByRole('button', { name: 'Copy' }).click();
  return kept && (await onClipboard('copied a second time')) && (await offer.count()) === 0;
});
await check('a later copy that the browser lets through takes the offer away', async () => {
  await desk.evaluate(() => {
    const real = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = () => { navigator.clipboard.writeText = real; return Promise.reject(new DOMException('not now', 'NotAllowedError')); };
  });
  await copyInBox('copied a third time');
  await desk.locator('.terminal-pane.active .offer').waitFor({ timeout: 10000 });
  await copyInBox('copied a fourth time');
  return (await onClipboard('copied a fourth time')) && (await desk.locator('.offer').count()) === 0;
});
await check('the box cannot read the clipboard of the browser: the terminal does not answer the request', async () => {
  await desk.evaluate(() => navigator.clipboard.writeText('what only the owner knows'));
  const asked = typed.length;
  tmux(['refresh-client', '-l', '-t', terminal()]);
  await desk.waitForTimeout(3000);
  return (await clipboard()) === 'what only the owner knows' && !typed.slice(asked).some((frame) => frame.includes(']52;'));
});

await check('closing the tab leaves the agent running', async () => {
  await desk.locator('#tabs .tab .close').click();
  await desk.waitForTimeout(6000);
  return (await desk.locator('#tabs .tab').count()) === 0 && (await desk.locator('.box .row', { hasText: 'agent-1' }).locator('.lamp.on').count()) === 1;
});

await check('a stopped agent can be taken off the list, and its tab goes with it', async () => {
  desk.on('dialog', (d) => d.accept());
  const listed = () => desk.locator('.box .agent .name').allInnerTexts();
  await desk.getByText('+ New agent').click();
  await desk.waitForSelector('#tabs .tab.active', { timeout: 60000 });
  const row = desk.locator('.box .row', { hasText: 'agent-2' });
  await row.getByText('stop').click({ timeout: 20000 });
  await row.getByText('remove').click({ timeout: 20000 });
  await desk.waitForFunction(() => ![...document.querySelectorAll('.box .agent .name')].some((n) => n.textContent === 'agent-2'), null, { timeout: 20000 });
  return (await desk.locator('#tabs .tab').count()) === 0 && (await listed()).includes('agent-1');
});

// The owner's Chrome: a switch per project of this machine, with the extension's token in its dialog.
const chromeSwitch = (page, text) => page.locator('.project .controls button', { hasText: text });
await check('a project has a switch for the owner\'s Chrome, off at first', async () => (await chromeSwitch(desk, 'Chrome: off').count()) === 1);
await check('its dialog allows Chrome for the project and takes the extension\'s token without showing it', async () => {
  await chromeSwitch(desk, 'Chrome: off').click();
  const dialog = desk.locator('dialog');
  await dialog.getByRole('button', { name: 'Allow your Chrome' }).click();
  await dialog.locator('h3', { hasText: /^Allowed for this project$/ }).waitFor({ timeout: 10000 });
  await dialog.locator('input[type=password]').fill('ui-check-token-123456');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.getByText('Its token is saved on this machine').waitFor({ timeout: 10000 });
  const shown = await dialog.innerText();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await chromeSwitch(desk, 'Chrome: on').waitFor({ timeout: 10000 });
  return !shown.includes('ui-check-token-123456');
});

// Two machines: the laptop asks, the desk takes the code.
await laptop.goto(LAPTOP_URL);
await laptop.waitForSelector('#machines');
let code = '';
await check('the laptop shows a code for the desk', async () => {
  await laptop.locator('#machines').click();
  await laptop.getByPlaceholder('its name or address in the network').fill(`127.0.0.1:${DESK_LAN}`);
  await laptop.getByRole('button', { name: 'Connect', exact: true }).click();
  code = (await laptop.locator('.token').innerText({ timeout: 15000 })).trim();
  return /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(code);
});
await check('the desk says that a machine waits', async () => {
  await desk.waitForFunction(() => document.querySelector('#machines')?.textContent?.includes('waiting'), null, { timeout: 15000 });
});
await check('the desk refuses a wrong code and says so', async () => {
  await desk.locator('#machines').click();
  await desk.getByPlaceholder('the code that machine shows').fill('0000-0000-0000-0000');
  await desk.getByRole('button', { name: 'Accept' }).click();
  await desk.waitForFunction(() => document.querySelector('dialog .error')?.textContent?.includes('No machine is waiting'), null, { timeout: 10000 });
});
await check('the right code pairs them, and the laptop can show the desk\'s project', async () => {
  await desk.getByPlaceholder('the code that machine shows').fill(code.toLowerCase());
  await desk.getByRole('button', { name: 'Accept' }).click();
  await laptop.getByRole('button', { name: 'Show here' }).click({ timeout: 20000 });
  await laptop.getByRole('button', { name: 'Close' }).click();
  await laptop.waitForSelector('.project');
  return (await names(laptop)).includes(PROJECT);
});
await check('the laptop shows no switch for the Chrome of the desk', async () => (await chromeSwitch(laptop, 'Chrome').count()) === 0);
await check('the laptop opens a terminal of the desk\'s agent', async () => {
  await laptop.locator('.box .agent', { hasText: 'agent-1' }).first().click();
  await laptop.waitForFunction(() => (document.querySelector('.terminal-pane.active .xterm-rows')?.textContent ?? '').trim().length > 20, null, { timeout: 30000 });
});
await check('after the desk forgets the laptop, the laptop says why the project is gone', async () => {
  await desk.getByRole('button', { name: 'Forget this machine' }).click();
  await laptop.waitForFunction(() => document.querySelector('.project .sync')?.textContent?.includes('no longer accepts this machine'), null, { timeout: 20000 });
});

// A publication, with the node's answers canned: what the page shows and what it sends.
const plan = { repository: 'ada/app', visibility: 'public', branch: 'main', branches: ['main'], base: 'b'.repeat(40), source: 'c'.repeat(40), files: [
  { path: 'src/app.js', status: 'new' }, { path: 'docs/draft.md', status: 'new' }, { path: 'test/fixture.js', status: 'new', suspect: true },
  { path: 'notes.jsonl', status: 'new', kept: 'a session log or data file' }, { path: 'README.md', status: 'changed' },
] };
let sent = null;
const review = await open();
await review.route('**/api/projects', async (route) => {
  const res = await route.fetch();
  const json = await res.json();
  for (const p of json.data.projects) p.publish = true;
  await route.fulfill({ response: res, json });
});
await review.route('**/api/projects/*/publish**', async (route) => {
  const req = route.request();
  if (req.method() === 'POST') { sent = req.postDataJSON(); return route.fulfill({ json: { ok: true, data: { published: sent.paths.length, left: 1, commit: 'd'.repeat(40) } } }); }
  if (new URL(req.url()).pathname.endsWith('/diff')) return route.fulfill({ json: { ok: true, data: { text: '+export const answer = 42;\n' } } });
  return route.fulfill({ json: { ok: true, data: plan } });
});
await review.goto(process.env.DESK_URL_2);
await check('a publication starts with nothing ticked, and a private file has no tick', async () => {
  await review.getByRole('button', { name: 'Publish…' }).click();
  await review.waitForSelector('dialog form');
  return (await review.locator('dialog input[type=checkbox]:checked').count()) === 0
    && (await review.locator('dialog .line', { hasText: 'notes.jsonl' }).locator('input').count()) === 0;
});
await check('it shows the text of a change', async () => {
  await review.getByRole('button', { name: 'src/app.js' }).click();
  await review.waitForFunction(() => document.querySelector('dialog .diff')?.textContent?.includes('answer = 42'), null, { timeout: 10000 });
});
await check('nothing is sent while nothing is ticked', async () => {
  await review.getByPlaceholder('what this publication is, in one line').fill('Add the feature');
  await review.getByRole('button', { name: 'Publish the ticked files' }).click();
  await review.waitForFunction(() => document.querySelector('dialog .error')?.textContent?.includes('Tick at least one file'));
  return sent === null;
});
await check('it sends exactly the ticked files, the reviewed commits and the owner\'s word about a look-alike', async () => {
  await review.locator('dialog .line', { hasText: 'src/app.js' }).locator('input').check();
  await review.locator('dialog .line', { hasText: 'test/fixture.js' }).locator('input').check();
  await review.getByLabel('Something in it looks like a token or a password. I read it: it is none.').check();
  await review.getByRole('button', { name: 'Publish the ticked files' }).click();
  await review.waitForFunction(() => document.querySelector('dialog')?.textContent?.includes('Published to ada/app'), null, { timeout: 10000 });
  return JSON.stringify(sent) === JSON.stringify({ branch: 'main', base: plan.base, source: plan.source, paths: ['src/app.js', 'test/fixture.js'], notSecret: ['test/fixture.js'], message: 'Add the feature' });
});

await review.unrouteAll({ behavior: 'ignoreErrors' });
await browser.close();
process.exit(failed ? 1 : 0);
