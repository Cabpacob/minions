// Branches between the owner's checkout and the project's clone in the box (docs/design/boxes.md, step 2.4). Both
// ways go through git bundles and the data git dir; the box never gets a key or a remote it can reach.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { projectPaths } from '../core/paths.js';
import { PROJECT_CODE } from '../data/sync.js';
import { boxGit, boxState, containerName } from './box.js';
import { saveBox } from './save.js';
import { REPO_DIR } from './seed.js';

const BUNDLE = 'minions-push.bundle';

export async function boxPull(projectId: string, repoPath: string, o: { runner?: Runner } = {}) {
  const runner = o.runner ?? run;
  // The box's newest commits first, when it runs; otherwise what the last sync saved.
  if ((await boxState(projectId, runner))?.running) await saveBox(projectId, repoPath, { push: false, runner });
  const git = (args: string[]) => runner('git', ['-C', repoPath, ...args], { allowFailure: true });
  await git(['fetch', '--quiet', '--no-tags', projectPaths(projectId).dataGitDir, `+refs/heads/${PROJECT_CODE}/*:refs/remotes/box/*`]);
  return { branches: (await git(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/box/'])).stdout.split('\n').filter(Boolean) };
}

export async function boxPush(projectId: string, repoPath: string, o: { runner?: Runner } = {}) {
  const runner = o.runner ?? run;
  if (!(await boxState(projectId, runner))?.running) throw new MinionsError('PRECONDITION', 'The box is not running.', 'Run `minions box up`.');
  const bundle = join(projectPaths(projectId).boxDir, 'internal', 'tmp', BUNDLE);
  try {
    await runner('git', ['-C', repoPath, 'bundle', 'create', bundle, '--branches', '--tags']);
    const box = boxGit(projectId, runner);
    const r = await box(REPO_DIR, ['fetch', '--quiet', '--no-tags', `/tmp/${BUNDLE}`, '+refs/heads/*:refs/remotes/host/*']);
    if (r.code !== 0) throw new MinionsError('INTERNAL', `The box could not take the branches (${containerName(projectId)}): ${r.stderr.trim().slice(-200)}`);
    return { branches: (await box(REPO_DIR, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/host/'])).stdout.split('\n').filter(Boolean) };
  } finally {
    await rm(bundle, { force: true });
  }
}
