// The project's GitHub repositories: the main one, the private data one beside it, and the visibility check every
// data push waits for (docs/design/boxes.md, "Data repository").
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';

export interface GithubRepo { owner: string; name: string }
export type Visibility = 'public' | 'private' | 'internal' | 'missing';

export function parseGithubUrl(url: string): GithubRepo | null {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1]!, name: m[2]! } : null;
}

export const fullName = (r: GithubRepo) => `${r.owner}/${r.name}`;
export const dataRepoOf = (main: GithubRepo): GithubRepo => ({ owner: main.owner, name: `${main.name}-data` });
export const sshUrl = (r: GithubRepo) => `git@github.com:${fullName(r)}.git`;

export async function visibility(repo: GithubRepo, runner: Runner = run): Promise<Visibility> {
  const r = await runner('gh', ['api', `repos/${fullName(repo)}`, '--jq', '.visibility'], { allowFailure: true, timeoutMs: 30_000 });
  const v = r.stdout.trim();
  if (r.code === 0 && (v === 'public' || v === 'private' || v === 'internal')) return v;
  if (r.code !== 0 && /HTTP 404|Not Found/.test(r.stderr)) return 'missing';
  throw new MinionsError('NETWORK_RETRYABLE', `Could not read the visibility of ${fullName(repo)} from GitHub.`,
    'Check `gh auth status` and the network.', { stderr: r.stderr.trim().slice(-300) });
}

export async function requirePrivate(repo: GithubRepo, runner: Runner = run): Promise<void> {
  const v = await visibility(repo, runner);
  if (v === 'private') return;
  throw new MinionsError('POLICY_DENIED', `${fullName(repo)} is ${v === 'missing' ? 'missing' : v}: data goes only to a private repository.`,
    v === 'missing' ? 'Run `minions data init` to create it.' : 'Make it private on GitHub, then sync again.');
}

export async function createPrivate(repo: GithubRepo, runner: Runner = run): Promise<void> {
  await runner('gh', ['repo', 'create', fullName(repo), '--private', '--description', 'minions project data (private)'], { timeoutMs: 60_000 });
}
