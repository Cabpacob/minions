// A Claude Code PostToolUse hook for agents in the box (docs/design/boxes.md, step 2.9): secrets in a tool's
// output are masked before the model sees them, so they do not spread through the dialog. The snapshot masks
// the stored dialog anyway; this stops the value earlier.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { knownForms, maskBuffer } from './mask.js';
import { harvest, secretKind } from './secret-files.js';

// The secret files an agent is most likely to print: the Claude login and the env files of its directory.
export async function nearbySecrets(home: string, cwd: string, config = join(home, '.claude')): Promise<string[]> {
  const files = [join(config, '.credentials.json'), join(config, '.claude.json'), join(home, '.claude.json'),
    ...(await readdir(cwd).catch(() => [] as string[])).filter((n) => secretKind(n) === 'structured').map((n) => join(cwd, n))];
  const values: string[] = [];
  for (const f of files) values.push(...harvest(await readFile(f, 'utf8').catch(() => ''), 'structured'));
  return values;
}

// Masks every string of the tool's response and keeps its shape, which Claude Code requires of a replacement.
export function maskResponse(response: unknown, known: Iterable<string>): { response: unknown; masked: number } {
  const forms = knownForms(known);
  let masked = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const m = maskBuffer(Buffer.from(v, 'utf8'), forms);
      masked += m.masked;
      return m.masked ? m.data.toString('utf8') : v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { response: walk(response), masked };
}

// The hook's answer for its stdin, or null when nothing is masked.
export async function maskOutputHook(stdin: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const input = JSON.parse(stdin) as { tool_response?: unknown; cwd?: string };
  if (input.tool_response === undefined) return null;
  const r = maskResponse(input.tool_response, await nearbySecrets(env.HOME ?? '/home/agent', input.cwd ?? process.cwd(), env.CLAUDE_CONFIG_DIR || undefined));
  return r.masked ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: r.response } }) : null;
}
