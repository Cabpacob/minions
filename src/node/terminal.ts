// A browser terminal on an agent's tmux session (docs/design/boxes.md, stage 4): WebSocket, pseudo-terminal,
// `tmux attach`. The agent is started when it does not run; closing the socket only detaches from it.
import type { WebSocket } from 'ws';
import { agentStart, attachArgs } from '../box/agents.js';
import { EXTERNAL, externalAttachArgs, externalStart } from '../box/external.js';
import { COORDINATOR, teamAttachArgs, WORKERS } from '../box/team.js';

export interface TerminalTarget { projectId: string; agent: string; cols: number; rows: number }

const size = (n: unknown, fallback: number) => (typeof n === 'number' && n >= 2 && n <= 1000 ? Math.floor(n) : fallback);

export async function attachTerminal(ws: WebSocket, t: TerminalTarget, repoPath: string): Promise<void> {
  let command: [string, string[]];
  if (t.agent === EXTERNAL) {
    await externalStart(t.projectId, repoPath);
    command = ['tmux', externalAttachArgs(t.projectId)];
  } else {
    await agentStart(t.projectId, t.agent);
    command = ['docker', t.agent === COORDINATOR || t.agent === WORKERS ? await teamAttachArgs(t.projectId, t.agent, 'xterm-256color') : attachArgs(t.projectId, t.agent, 'xterm-256color')];
  }
  // A native module, loaded only here: every other command works without it (inside a box it is not installed).
  const pty = await import('@lydell/node-pty');
  const p = pty.spawn(command[0], command[1], { name: 'xterm-256color', cols: size(t.cols, 120), rows: size(t.rows, 40), encoding: null, env: { ...process.env, TERM: 'xterm-256color' } });
  p.onData((d) => { if (ws.readyState === ws.OPEN) ws.send(d); });
  p.onExit(() => ws.close());
  ws.on('message', (m) => {
    try {
      const c = JSON.parse(String(m)) as { type?: string; data?: unknown; cols?: unknown; rows?: unknown };
      if (c.type === 'input' && typeof c.data === 'string') p.write(c.data);
      if (c.type === 'resize') p.resize(size(c.cols, 120), size(c.rows, 40));
    } catch { /* not a message of ours */ }
  });
  ws.on('close', () => p.kill());
}
