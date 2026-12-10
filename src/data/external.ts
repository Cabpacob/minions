// The external agent's memory and dialogs. Claude Code keeps them in its config directory under
// projects/<project root, every other character as a dash>; a sync copies them into box/external so the
// snapshot holds them, and a restore puts them back on a machine that has none (docs/design/boxes.md, step 2.8).
import { cp, lstat, mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SAVED = join('external', 'claude-project');

export const claudeProjectDir = (repoPath: string, env: NodeJS.ProcessEnv = process.env) =>
  join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', repoPath.replace(/[^A-Za-z0-9]/g, '-'));

// Copies what is new or changed; a file is left alone when its size and time already match.
async function copyNewer(from: string, to: string): Promise<number> {
  let copied = 0;
  await cp(from, to, {
    recursive: true, preserveTimestamps: true, force: true,
    filter: async (src, dest) => {
      const s = await lstat(src);
      if (s.isDirectory()) return true;
      if (!s.isFile()) return false;
      const d = await lstat(dest).catch(() => null);
      if (d && d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2) return false;
      copied++;
      return true;
    },
  });
  return copied;
}

export async function saveExternal(boxDir: string, repoPath: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const from = claudeProjectDir(repoPath, env);
  if (!(await lstat(from).catch(() => null))?.isDirectory()) return 0;
  await mkdir(join(boxDir, 'external'), { recursive: true, mode: 0o700 });
  return copyNewer(from, join(boxDir, SAVED));
}

export async function restoreExternal(boxDir: string, repoPath: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const from = join(boxDir, SAVED);
  const to = claudeProjectDir(repoPath, env);
  if (!(await lstat(from).catch(() => null))?.isDirectory() || (await readdir(to).catch(() => [])).length) return false;
  await mkdir(to, { recursive: true, mode: 0o700 });
  await copyNewer(from, to);
  return true;
}
