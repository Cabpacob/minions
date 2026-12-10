// `minions data restore`: rebuilds an empty box from the data repository (docs/design/boxes.md, step 1.4).
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run } from '../core/exec.js';
import { projectPaths } from '../core/paths.js';
import { restoreExternal } from './external.js';
import { restoreRepos } from './repos.js';
import { secretKind } from './secret-files.js';
import { BRANCH, ensureDataRepo } from './snapshot.js';
import { git, lock, type DataDeps } from './sync.js';

const REMOTE = 'refs/remotes/origin/main';

export async function dataRestore(projectId: string, o: DataDeps & { repoPath?: string } = {}) {
  const runner = o.runner ?? run;
  const paths = projectPaths(projectId);
  await mkdir(paths.boxDir, { recursive: true, mode: 0o700 });
  if ((await readdir(paths.boxDir)).length) {
    throw new MinionsError('CONFLICT', `The box at ${paths.boxDir} is not empty; a restore would overwrite it.`, 'Move it away first.');
  }
  const unlock = await lock(paths.dir);
  try {
    await ensureDataRepo(paths.dataGitDir, runner);
    const rev = async (ref: string) => (await git(runner, paths.dataGitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], true)).stdout.trim() || null;
    if ((await git(runner, paths.dataGitDir, ['remote'], true)).stdout.split('\n').includes('origin')) {
      await git(runner, paths.dataGitDir, ['fetch', '--quiet', '--no-tags', 'origin', `+${BRANCH}:${REMOTE}`, '+refs/heads/code/*:refs/remotes/origin/code/*', '+refs/tags/code/*:refs/remotes/origin/code-tags/*'], true);
      // A code ref this machine lacks comes from the remote; one it has is kept.
      const have = new Set((await git(runner, paths.dataGitDir, ['for-each-ref', '--format=%(refname)', 'refs/heads/code/', 'refs/tags/code/'])).stdout.split('\n'));
      const missing = (await git(runner, paths.dataGitDir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes/origin/code/', 'refs/remotes/origin/code-tags/'])).stdout.split('\n').filter(Boolean)
        .map((l) => l.split(' ') as [string, string])
        .map(([sha, ref]) => [sha, ref.replace('refs/remotes/origin/code-tags/', 'refs/tags/code/').replace('refs/remotes/origin/code/', 'refs/heads/code/')] as const)
        .filter(([, ref]) => !have.has(ref));
      if (missing.length) await runner('git', ['--git-dir', paths.dataGitDir, 'update-ref', '--stdin'], { input: missing.map(([sha, ref]) => `update ${ref} ${sha}\n`).join('') });
    }
    const [local, remote] = [await rev(BRANCH), await rev(REMOTE)];
    // The remote wins only when this machine has nothing newer of its own.
    const behind = local && remote && local !== remote && (await git(runner, paths.dataGitDir, ['merge-base', '--is-ancestor', local, remote], true)).code === 0;
    if (remote && (!local || behind)) await git(runner, paths.dataGitDir, ['update-ref', BRANCH, remote]);
    const commit = await rev(BRANCH);
    if (!commit) throw new MinionsError('PRECONDITION', 'The data repository has no snapshot to restore.', 'Run `minions data init`, or check the network and `ssh -T git@github.com`.');

    // Attribute and line-ending settings, also those of .gitattributes files inside the box, must not change a byte.
    await mkdir(join(paths.dataGitDir, 'info'), { recursive: true });
    await writeFile(join(paths.dataGitDir, 'info', 'attributes'), '* -text -filter -ident -eol -working-tree-encoding\n');
    await git(runner, paths.dataGitDir, ['-c', 'core.autocrlf=false', '--work-tree', paths.boxDir, 'checkout', '--force', commit, '--', '.']);
    await rm(join(paths.dataGitDir, 'index'), { force: true });

    const all = (await git(runner, paths.dataGitDir, ['ls-tree', '-r', '-z', '--name-only', commit])).stdout.split('\0').filter(Boolean);
    const secrets = all.filter((p) => secretKind(p));
    // A Claude login file without its tokens only confuses Claude Code: without the file it asks to log in.
    for (const p of secrets.filter((x) => x.endsWith('/.credentials.json'))) await rm(join(paths.boxDir, p), { force: true });
    const repos = await restoreRepos(paths.boxDir, paths.dataGitDir, runner);
    const external = o.repoPath ? await restoreExternal(paths.boxDir, o.repoPath) : false;
    return { commit, files: all.length, secrets, repos, external, boxDir: paths.boxDir };
  } finally {
    await unlock();
  }
}
