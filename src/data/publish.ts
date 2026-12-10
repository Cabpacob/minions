// Publishing to a public main repository (docs/design/boxes.md, "Privacy layers", layer 3). Nothing of a box's
// branch reaches a public repository by itself. The owner reviews what differs from the public branch and names
// the files to publish; the node then makes ONE commit on top of the public branch that holds exactly those files
// as they were reviewed, and pushes it. The branch's own commits stay in the private data repository, so a file
// that was added and removed in between, or never approved, is never published.
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { globToRegExp } from '../config/capabilities.js';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { projectPaths } from '../core/paths.js';
import { fullName, parseGithubUrl, sshUrl, visibility, type Visibility } from './github.js';
import { knownForms, maskBuffer } from './mask.js';
import { boxSecrets } from './snapshot.js';
import { git, hostSecrets, PROJECT_CODE } from './sync.js';

const execFileP = promisify(execFile);
const CODE = `refs/heads/${PROJECT_CODE}/`;
const PUBLIC = 'refs/minions/public/';
const MAX_SCAN_BYTES = 20 * 1024 * 1024;

// Never published, whatever the owner ticks: what agents and sessions leave behind, and files that hold data.
export const REFUSED: readonly [glob: string, why: string][] = [
  ['.claude/**', 'Claude Code state'], ['**/.claude/**', 'Claude Code state'], ['**/memory.md', 'agent memory'],
  ['**/*.jsonl', 'a session log or data file'], ['**/*.log', 'a log'], ['**/logs/**', 'a log'],
  ['**/.env', 'a secrets file'], ['**/.env.*', 'a secrets file'], ['**/user-data/**', 'user data'], ['**/private/**', 'private data'],
  ['**/.playwright-mcp/**', 'browser snapshots'], ['**/*.sqlite', 'a database'], ['**/*.sqlite3', 'a database'], ['**/*.db', 'a database'],
];
const ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template)$/;
// A name with a line break or another control character is read differently by every tool that meets it.
const ODD_NAME = /[\u0000-\u001f\u007f\ufffd]/;
export function refusedWhy(path: string): string | null {
  if (ODD_NAME.test(path)) return 'a file name with control characters';
  // The rules are in lower case, and so is what they are held against: `.ENV` is `.env` on many machines.
  const p = path.toLowerCase();
  const template = ENV_TEMPLATE.test(p);
  for (const [glob, why] of REFUSED) {
    // A template of an env file is exempt from the env rule, and from no other.
    if (template && glob === '**/.env.*') continue;
    const rule = globToRegExp(glob);
    // An entry that itself has the name of a refused folder (a link, a submodule) is refused like what is under it.
    if ([p, `x/${p}`, `${p}/x`, `x/${p}/x`].some((candidate) => rule.test(candidate))) return why;
  }
  return null;
}

export interface PublishFile {
  path: string; status: 'new' | 'changed' | 'deleted'; blob: string | null; mode: string | null;
  /** Why the file is never published: a refused path, or a secret of this project found in it. */
  kept?: string;
  /** Published only when the owner says so for this file: something in it looks like a token or a password, or it is binary. */
  suspect?: boolean;
  /** Its content cannot be shown as text, so it cannot be checked by reading either. */
  binary?: boolean;
}
export interface PublishPlan { repository: string; visibility: Visibility | 'unknown'; branch: string; branches: string[]; base: string | null; source: string; files: PublishFile[] }
export interface PublishDeps { runner?: Runner; remote?: { url: string; name: string; visibility: Visibility | 'unknown' }; now?: () => Date }

async function remoteOf(repoPath: string, o: PublishDeps) {
  if (o.remote) return o.remote;
  const runner = o.runner ?? run;
  const main = parseGithubUrl((await runner('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], { allowFailure: true })).stdout);
  if (!main) throw new MinionsError('PRECONDITION', 'This project has no GitHub origin to publish to.');
  return { url: sshUrl(main), name: fullName(main), visibility: await visibility(main, runner).catch(() => 'unknown' as const) };
}

const emptyTree = async (gitDir: string, runner: Runner) => (await runner('git', ['--git-dir', gitDir, 'mktree'], { input: '' })).stdout.trim();
const secretForms = async (projectId: string, runner: Runner) => knownForms([...await hostSecrets(projectId, runner), ...await boxSecrets(projectPaths(projectId).boxDir)]);
const blobOf = async (gitDir: string, sha: string): Promise<Buffer> =>
  (await execFileP('git', ['--git-dir', gitDir, 'cat-file', 'blob', sha], { encoding: 'buffer', maxBuffer: 1 << 30 })).stdout;

/** What a publication of `branch` would change in the public repository, as of the box's last save. */
export async function publishPlan(projectId: string, repoPath: string, o: PublishDeps & { branch?: string; source?: string } = {}): Promise<PublishPlan> {
  const runner = o.runner ?? run;
  const gitDir = projectPaths(projectId).dataGitDir;
  const remote = await remoteOf(repoPath, o);
  const refs = (await git(runner, gitDir, ['for-each-ref', '--format=%(refname)', CODE], true)).stdout.split('\n').filter(Boolean);
  const branches = refs.map((r) => r.slice(CODE.length)).filter((b) => b !== '_stash');
  if (!branches.length) throw new MinionsError('PRECONDITION', 'The box has no saved branch yet.', 'Start the box and save it (`minions data sync`), then try again.');
  const head = (await runner('git', ['-C', repoPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true })).stdout.trim();
  const branch = o.branch ?? (branches.includes(head) ? head : branches[0]!);
  if (!branches.includes(branch)) throw new MinionsError('NOT_FOUND', `The box has no branch ${branch}.`, `Its branches: ${branches.join(', ')}.`);
  const tip = (await git(runner, gitDir, ['rev-parse', '--verify', `${CODE}${branch}^{commit}`])).stdout.trim();
  const source = o.source ?? tip;
  // What was reviewed is published, also when the branch has moved on since; but only a commit of this branch.
  if (source !== tip && (!/^[0-9a-f]{40,64}$/.test(source) || (await git(runner, gitDir, ['merge-base', '--is-ancestor', source, tip], true)).code !== 0)) {
    throw new MinionsError('POLICY_DENIED', `${source.slice(0, 12)} is not a commit of ${branch} in the box.`);
  }
  const fetched = await git(runner, gitDir, ['fetch', '--quiet', '--no-tags', remote.url, `+refs/heads/${branch}:${PUBLIC}${branch}`], true);
  const gone = fetched.code !== 0 && /couldn't find remote ref|no such ref/i.test(fetched.stderr);
  if (fetched.code !== 0 && !gone) throw new MinionsError('NETWORK_RETRYABLE', `${remote.name} cannot be read.`, 'Check the network and `ssh -T git@github.com`.', { stderr: fetched.stderr.trim().slice(-300) });
  const base = gone ? null : (await git(runner, gitDir, ['rev-parse', '--verify', `${PUBLIC}${branch}^{commit}`])).stdout.trim();
  const raw = (await git(runner, gitDir, ['diff-tree', '-r', '--no-renames', '--raw', '-z', '--no-commit-id', base ?? await emptyTree(gitDir, runner), source])).stdout.split('\0');
  const known = (await secretForms(projectId, runner)).map((f) => Buffer.from(f, 'latin1'));
  const files: PublishFile[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , sha, letter] = raw[i]!.split(' ');
    const path = raw[i + 1]!;
    const f: PublishFile = letter === 'D' ? { path, status: 'deleted', blob: null, mode: null } : { path, status: letter === 'A' ? 'new' : 'changed', blob: sha!, mode: mode! };
    const why = refusedWhy(path);
    if (why && f.status !== 'deleted') f.kept = why;
    else if (f.blob && mode !== '160000') {
      const size = Number((await git(runner, gitDir, ['cat-file', '-s', f.blob])).stdout.trim());
      if (!(size <= MAX_SCAN_BYTES)) f.kept = 'too large to check for secrets';
      else {
        const data = await blobOf(gitDir, f.blob);
        if (known.some((k) => data.includes(k))) f.kept = 'it holds a secret of this project';
        // A secret can hide in a form no pattern sees (compressed, another encoding): what cannot be read is not waved through.
        else if (data.subarray(0, 8000).includes(0)) { f.suspect = true; f.binary = true; }
        else if (maskBuffer(data, []).masked > 0) f.suspect = true;
      }
    }
    files.push(f);
  }
  return { repository: remote.name, visibility: remote.visibility, branch, branches, base, source, files };
}

/** The text of one change of a plan, for the owner to read before ticking it. */
export async function publishDiff(projectId: string, o: { base: string | null; source: string; path: string; runner?: Runner }): Promise<string> {
  const runner = o.runner ?? run;
  const gitDir = projectPaths(projectId).dataGitDir;
  for (const sha of [o.base, o.source]) if (sha !== null && !/^[0-9a-f]{40,64}$/.test(sha)) throw new MinionsError('PRECONDITION', 'Not a commit.');
  // The path is that file and nothing else: `:(icase)x` or `:/x` would show the change of another one.
  const r = await git(runner, gitDir, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-renames', o.base ?? await emptyTree(gitDir, runner), o.source, '--', o.path], true);
  return r.stdout.length > 200_000 ? `${r.stdout.slice(0, 200_000)}\n... (the rest is not shown; the file is long)\n` : r.stdout;
}

/**
 * Publishes the named paths of a reviewed plan as one commit on the public branch. `base` and `source` are the
 * commits the owner looked at: when the public branch has moved since, nothing is published.
 */
export async function publish(projectId: string, repoPath: string, o: PublishDeps & { branch: string; base: string | null; source: string; paths: string[]; notSecret?: string[]; message: string }) {
  const runner = o.runner ?? run;
  const paths = projectPaths(projectId);
  const gitDir = paths.dataGitDir;
  const remote = await remoteOf(repoPath, o);
  const plan = await publishPlan(projectId, repoPath, { ...o, remote });
  if (plan.visibility === 'private') throw new MinionsError('PRECONDITION', `${plan.repository} is private: every save pushes its branches there.`);
  if (plan.visibility !== 'public') throw new MinionsError('POLICY_DENIED', `GitHub does not say that ${plan.repository} is public (${plan.visibility}).`, 'Check `gh auth status` and the repository.');
  if (plan.base !== o.base) throw new MinionsError('CONFLICT', `${plan.repository} has new commits on ${o.branch} since you looked.`, 'Bring them into the box (`minions box push`), then review again.');
  const message = o.message.trim();
  if (!message) throw new MinionsError('PRECONDITION', 'A publication needs a commit message.');
  if (maskBuffer(Buffer.from(message), await secretForms(projectId, runner)).masked > 0) throw new MinionsError('POLICY_DENIED', 'The commit message holds something that looks like a secret.');
  const chosen = [...new Set(o.paths)].map((path) => {
    const f = plan.files.find((x) => x.path === path);
    if (!f) throw new MinionsError('POLICY_DENIED', `${path} is not among the reviewed changes.`);
    if (f.kept) throw new MinionsError('POLICY_DENIED', `${path} is never published: ${f.kept}.`);
    if (f.suspect && !o.notSecret?.includes(path)) throw new MinionsError('POLICY_DENIED', f.binary ? `${path} is binary: what is in it cannot be read here.` : `${path} holds something that looks like a token or a password.`, 'Look at it. When it holds no secret, say so for this file and publish again.');
    return f;
  });
  if (!chosen.length) throw new MinionsError('PRECONDITION', 'Nothing was chosen to publish.');

  const tmp = await mkdtemp(join(tmpdir(), 'minions-publish-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index'), GIT_TERMINAL_PROMPT: '0' };
    const plumb = (args: string[], input?: string) => runner('git', ['--git-dir', gitDir, ...args], { env, ...(input === undefined ? {} : { input }) });
    if (plan.base) await plumb(['read-tree', plan.base]);
    await plumb(['update-index', '-z', '--index-info'], chosen.map((f) => `${f.blob ? `${f.mode} ${f.blob}` : `0 ${'0'.repeat(plan.source.length)}`}\t${f.path}\0`).join(''));
    const tree = (await plumb(['write-tree'])).stdout.trim();
    const ident = async (key: string) => (await runner('git', ['-C', repoPath, 'config', key], { allowFailure: true })).stdout.trim();
    const [name, email] = [await ident('user.name'), await ident('user.email')];
    if (!name || !email) throw new MinionsError('PRECONDITION', 'git has no user.name and user.email for this checkout.', 'Set them with `git config`: the published commit needs an author.');
    const commit = (await runner('git', ['--git-dir', gitDir, 'commit-tree', tree, ...(plan.base ? ['-p', plan.base] : []), '-m', message],
      { env: { ...env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email } })).stdout.trim();
    const pushed = await git(runner, gitDir, ['push', '--quiet', remote.url, `${commit}:refs/heads/${o.branch}`], true);
    if (pushed.code !== 0) throw new MinionsError(/rejected|fetch first/.test(pushed.stderr) ? 'CONFLICT' : 'NETWORK_RETRYABLE', `Pushing to ${plan.repository} failed.`, 'Nothing was published. Review again.', { stderr: pushed.stderr.trim().slice(-300) });
    await git(runner, gitDir, ['update-ref', `${PUBLIC}${o.branch}`, commit]);
    const record = { at: (o.now ?? (() => new Date()))().toISOString(), repository: plan.repository, branch: o.branch, base: plan.base, source: plan.source, commit, message, files: chosen.map((f) => ({ path: f.path, status: f.status, blob: f.blob })) };
    await appendFile(join(paths.dir, 'publications.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return { repository: plan.repository, branch: o.branch, commit, published: chosen.length, left: plan.files.length - chosen.length };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
