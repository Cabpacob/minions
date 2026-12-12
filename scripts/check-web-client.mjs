// The browser part of scripts/check-web-client.sh: drives the web UI of one node in headless Chromium and prints PASS
// or FAIL per criterion. Reads the sign-in link, the box's container and the node's home from the environment.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
const require = createRequire(`${process.env.PLAYWRIGHT_DIR}/`);
const { chromium } = require('playwright');
const { URL: LINK, BOX, NODE_HOME, ID } = process.env;
const box = (...args) => execFileSync('docker', ['exec', BOX, ...args]).toString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const end = Date.now() + ms; for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() > end) return false; await sleep(250); } }
let failed = false;
const check = async (name, fn) => { try { if ((await fn()) === false) throw new Error('not so'); console.log(`PASS  ${name}`); } catch (e) { failed = true; console.log(`FAIL  ${name} (${String(e.message).split('\n')[0]})`); } };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1300, height: 850 } });
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(LINK).origin });
const page = await ctx.newPage();
// What the page types into its terminals: the agent of this check is not signed in, so its screen shows no prompt.
const sent = [];
page.on('websocket', (ws) => ws.on('framesent', (f) => sent.push(String(f.payload))));
const clip = () => page.evaluate(() => navigator.clipboard.readText());
const rows = () => page.evaluate(() => document.querySelector('.terminal-pane.active .xterm-rows')?.textContent ?? '');
await page.goto(LINK);
await page.waitForSelector('.project');

await check('a new agent opens its terminal', async () => {
  await page.getByText('+ New agent').click();
  await page.waitForSelector('#tabs .tab.active', { timeout: 60000 });
  return until(async () => (await rows()).trim().length > 20, 30000);
});
await check('a copy the agent makes reaches the clipboard just after a click in its terminal', async () => {
  await page.locator('.terminal-pane.active').click({ position: { x: 300, y: 300 } });
  box('sh', '-c', 'printf "copied from the box" | tmux -L agents load-buffer -w -');
  return until(async () => (await clip()) === 'copied from the box', 5000);
});
const offer = page.locator('.terminal-pane.active .offer');
await check('a copy the agent makes long after the last click is only offered', async () => {
  await page.evaluate(() => navigator.clipboard.writeText('mine'));
  await sleep(5600);
  box('sh', '-c', 'printf "sneaky" | tmux -L agents load-buffer -w -');
  await offer.waitFor({ timeout: 5000 });
  await offer.getByRole('button', { name: 'Dismiss' }).click();
  return (await clip()) === 'mine' && (await offer.count()) === 0;
});
await check('what is selected with Shift held is copied when the button is let go', async () => {
  const b = await page.locator('.terminal-pane.active .xterm-screen').boundingBox();
  await page.keyboard.down('Shift');
  await page.mouse.move(b.x + 5, b.y + 5); await page.mouse.down();
  await page.mouse.move(b.x + b.width - 10, b.y + 200, { steps: 8 }); await page.mouse.up();
  await page.keyboard.up('Shift');
  return until(async () => { const c = await clip(); return c !== 'mine' && c.trim().length > 10; }, 3000);
});
await check('Ctrl+C copies the page\'s selection and sends no ^C to the agent', async () => {
  await page.evaluate(() => navigator.clipboard.writeText('x'));
  const before = sent.length;
  await page.keyboard.press('Control+C');
  const copied = await until(async () => { const c = await clip(); return c !== 'x' && c.trim().length > 10; }, 3000);
  return copied && !sent.slice(before).some((f) => f.includes('\\u0003'));
});
await check('the button of an offer copies what is offered, not the page\'s selection', async () => {
  await sleep(5600);
  box('sh', '-c', 'printf "offered" | tmux -L agents load-buffer -w -');
  await offer.waitFor({ timeout: 5000 });
  if (!(await page.locator('.terminal-pane.active .xterm-selection div').count())) throw new Error('nothing is selected');
  await offer.getByRole('button', { name: 'Copy' }).click();
  return until(async () => (await clip()) === 'offered', 3000);
});
await check('Ctrl+C without a selection goes to the agent', async () => {
  await page.locator('.terminal-pane.active').click({ position: { x: 300, y: 300 } });
  const before = sent.length;
  await page.keyboard.press('Control+C');
  return until(() => sent.slice(before).some((f) => f.includes('\\u0003')), 3000);
});
await check('Attach puts a file in the box and pastes its path into the dialog', async () => {
  await page.locator('#pick').setInputFiles({ name: 'notes 1.txt', mimeType: 'text/plain', buffer: Buffer.from('hello box') });
  const path = await until(() => box('sh', '-c', 'ls /workspace/uploads/*-notes-1.txt 2>/dev/null').trim(), 15000);
  const frame = await until(() => sent.find((f) => f.includes('/workspace/uploads/')), 10000);
  return path && box('cat', path) === 'hello box' && JSON.parse(frame).data.includes(`${path} `);
});
await check('a pasted screenshot goes to the box as an image file', async () => {
  await page.evaluate(() => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
    document.querySelector('.terminal-pane.active textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  return until(() => box('sh', '-c', 'ls /workspace/uploads/').includes('-image.png'), 15000);
});
await check('a file dropped on the terminal goes to the box', async () => {
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['dropped'], 'dropped.md', { type: 'text/markdown' }));
    document.querySelector('.terminal-pane.active').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  return until(() => box('sh', '-c', 'cat /workspace/uploads/*-dropped.md 2>/dev/null') === 'dropped', 15000);
});
await check('rename gives agent-1 a new name in the box, in the list and on its tab', async () => {
  page.once('dialog', (d) => d.accept('taxes'));
  await page.locator('.box .row', { hasText: 'agent-1' }).getByText('rename').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.box .agent .name')].some((n) => n.textContent === 'taxes'), null, { timeout: 15000 });
  const sessions = box('tmux', '-L', 'agents', 'list-sessions', '-F', '#{session_name}');
  return sessions.includes('taxes') && !sessions.includes('agent-1') && (await page.locator('#tabs .tab.active').innerText()).includes('/ taxes');
});
await check('the open terminal stays attached after the rename', async () => {
  await page.locator('.terminal-pane.active').click({ position: { x: 300, y: 300 } });
  box('sh', '-c', 'printf "after rename" | tmux -L agents load-buffer -w -');
  return until(async () => (await clip()) === 'after rename', 5000);
});
await check('the session title shows under the agent name', async () => {
  box('tmux', '-L', 'agents', 'select-pane', '-t', 'taxes', '-T', '✳ Checking the titles of sessions that are long enough to need two lines');
  return page.waitForFunction(() => [...document.querySelectorAll('.box .topic')].some((n) => n.textContent === 'Checking the titles of sessions that are long enough to need two lines'), null, { timeout: 15000 }).then(() => true);
});
await check('Playwright off: the switch says so and a new agent starts without the Playwright servers', async () => {
  await page.getByText('Playwright: on').click();
  await page.waitForSelector('text=Playwright: off', { timeout: 15000 });
  if (!existsSync(`${NODE_HOME}/projects/${ID}/no-playwright`)) throw new Error('no marker');
  await page.getByText('+ New agent').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#tabs .tab')].length === 2, null, { timeout: 60000 });
  const cmds = box('tmux', '-L', 'agents', 'list-panes', '-a', '-F', '#{session_name} #{pane_start_command}');
  return /agent-1 .*mcpServers/.test(cmds) && !/agent-1 .*etc\/minions/.test(cmds) && /taxes .*\/etc\/minions\/mcp\.json/.test(cmds) && (await page.locator('button', { hasText: 'Chrome:' }).isDisabled());
});
await browser.close();
console.log(failed ? 'SOME FAILED' : 'ALL PASSED');
process.exit(failed ? 1 : 0);
