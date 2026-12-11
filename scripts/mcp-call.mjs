// Inside a box: starts one MCP server of /etc/minions/mcp.json the way Claude Code does (stdio), lists its tools
// and, when a page is given, opens it. For the live checks (check-box.sh, check-node.sh).
//   node mcp-call.mjs <server> [url]
// Prints "<server>: <n> tools" and "<server>: opened <url>, title: <title>" or "<server>: failed: <why>"; exits 1
// on a failure. The page it opened is closed again.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [name, url] = process.argv.slice(2);
const def = JSON.parse(readFileSync('/etc/minions/mcp.json', 'utf8')).mcpServers[name];
if (!def) { console.log(`${name}: no such server in /etc/minions/mcp.json`); process.exit(1); }
const child = spawn(def.command, def.args ?? [], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...def.env } });
const waiting = new Map();
let buf = '', id = 0;
child.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0;) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { /* not a message */ }
  }
});
const call = (method, params) => new Promise((resolve, reject) => {
  const n = ++id;
  const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), 90_000);
  waiting.set(n, (m) => { clearTimeout(timer); resolve(m); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
});
try {
  await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'minions-check', version: '1' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  console.log(`${name}: ${((await call('tools/list', {})).result?.tools ?? []).length} tools`);
  if (url) {
    const r = await call('tools/call', { name: 'browser_navigate', arguments: { url } });
    const text = JSON.stringify(r.result ?? r.error);
    if (r.error || r.result?.isError) throw new Error(text.slice(0, 400));
    console.log(`${name}: opened ${url}${/Page Title: ([^\\\n"]*)/.exec(text)?.[1] ? `, title: ${/Page Title: ([^\\\n"]*)/.exec(text)[1]}` : ''}`);
  }
} catch (e) {
  console.log(`${name}: failed: ${e.message}`);
  process.exitCode = 1;
} finally {
  if (url) await Promise.race([call('tools/call', { name: 'browser_close', arguments: {} }).catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
  child.kill();
}
