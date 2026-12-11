// What a new box starts with (docs/design/boxes.md, step 2.4): the project's code as a clone seeded from the
// owner's checkout through a git bundle, the owner's git identity, and Claude Code settings that fit a container.
// The box has no keys, and nothing here gives it any.
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, type Runner } from '../core/exec.js';
import { parseGithubUrl, sshUrl } from '../data/github.js';

export const REPO_DIR = '/workspace/repo';
const SEED = 'minions-seed.bundle';

async function writeNew(file: string, text: string): Promise<void> {
  if (existsSync(file)) return;
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, text, { mode: 0o600 });
}

export async function seedHome(boxDir: string, repoPath: string, runner: Runner = run, repoDir: string = REPO_DIR): Promise<void> {
  const home = join(boxDir, 'internal', 'home');
  const cfg = async (key: string) => (await runner('git', ['-C', repoPath, 'config', key], { allowFailure: true })).stdout.trim();
  const [name, email] = [await cfg('user.name'), await cfg('user.email')];
  await writeNew(join(home, '.gitconfig'), `${name && email ? `[user]\n\tname = ${name}\n\temail = ${email}\n` : ''}[init]\n\tdefaultBranch = main\n`);
  // The container is the boundary, so agents work without permission prompts, trust their workspace and are not
  // offered another permission mode.
  await writeNew(join(home, '.claude', 'settings.json'), `${JSON.stringify({ skipDangerousModePermissionPrompt: true, permissions: { defaultMode: 'bypassPermissions' } }, null, 2)}\n`);
  await writeNew(join(home, '.claude.json'), `${JSON.stringify({ hasSeenAutoDefaultNudge: true, projects: { [REPO_DIR]: { hasTrustDialogAccepted: true }, [repoDir]: { hasTrustDialogAccepted: true }, '/workspace': { hasTrustDialogAccepted: true } } }, null, 2)}\n`);
}

export async function seedRepo(boxDir: string, repoPath: string, container: string, runner: Runner = run): Promise<{ seeded: boolean; branch: string | null }> {
  if (existsSync(join(boxDir, 'internal', 'workspace', 'repo', '.git'))) return { seeded: false, branch: null };
  const git = (args: string[]) => runner('git', ['-C', repoPath, ...args], { allowFailure: true });
  if ((await git(['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) return { seeded: false, branch: null };
  const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim() || null;
  const bundle = join(boxDir, 'internal', 'tmp', SEED);
  try {
    await runner('git', ['-C', repoPath, 'bundle', 'create', bundle, '--branches', '--tags', 'HEAD']);
    await runner('docker', ['exec', container, 'git', 'clone', '--quiet', ...(branch ? ['--branch', branch] : []), `/tmp/${SEED}`, REPO_DIR]);
    // origin names the GitHub repository for reference; rebuilt from owner and name, so no credential in a URL gets in.
    const github = parseGithubUrl((await git(['remote', 'get-url', 'origin'])).stdout);
    await runner('docker', ['exec', container, 'git', '-C', REPO_DIR, 'remote', ...(github ? ['set-url', 'origin', sshUrl(github)] : ['remove', 'origin'])]);
  } finally {
    await rm(bundle, { force: true });
  }
  return { seeded: true, branch };
}
