// An early warning inside the box (docs/design/boxes.md, step 2.9): a commit is refused when a staged file holds
// a secret value that the box's secret files name. The authority stays with the host, which checks again when it
// takes the commits.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { run, type Runner } from '../core/exec.js';
import { knownForms } from './mask.js';
import { boxSecrets } from './snapshot.js';

const execFileP = promisify(execFile);

export async function stagedSecrets(repoDir: string, roots: readonly string[], runner: Runner = run): Promise<string[]> {
  const forms = knownForms((await Promise.all(roots.map((r) => boxSecrets(r)))).flat()).map((f) => Buffer.from(f, 'latin1'));
  if (!forms.length) return [];
  const staged = (await runner('git', ['-C', repoDir, 'diff', '--cached', '--name-only', '-z', '--diff-filter=AM'], { allowFailure: true })).stdout.split('\0').filter(Boolean);
  const hit: string[] = [];
  for (const path of staged) {
    const blob = (await execFileP('git', ['-C', repoDir, 'cat-file', 'blob', `:${path}`], { encoding: 'buffer', maxBuffer: 1 << 30 }).catch(() => null))?.stdout;
    if (blob && forms.some((f) => blob.includes(f))) hit.push(path);
  }
  return hit;
}
