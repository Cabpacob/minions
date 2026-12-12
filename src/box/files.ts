// Files the owner gives an agent from the web page: a paste, a drop or a pick (docs/design/web-client.md, step 2).
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { ensureRealDir } from '../core/fsutil.js';
import { boxState, containerName } from './box.js';
import { EXTERNAL } from './external.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** A request with one such file in base64, and room for the rest of its JSON. */
export const MAX_FILE_BODY = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 65536;
// Outside the clone: saved with the rest of /workspace to the data repository, never offered for publishing.
export const BOX_UPLOADS = '/workspace/uploads';

/** A name that is one plain path element: letters, digits, dot, dash and underscore, its end (the extension) kept. */
export function uploadName(name: string, now: Date): string {
  const plain = name.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+/, '').slice(-80) || 'file';
  return `${now.toISOString().replace(/\D/g, '').slice(0, 14)}-${plain}`;
}

/** Puts the file where the agent can read it and gives the path as the agent sees it. */
export async function saveUpload(projectId: string, repoPath: string, agent: string, name: string, data: Buffer,
  o: { runner?: Runner; now?: Date } = {}): Promise<{ path: string; bytes: number }> {
  if (!data.length) throw new MinionsError('PRECONDITION', 'The file is empty.');
  if (data.length > MAX_FILE_BYTES) throw new MinionsError('PRECONDITION', `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  const file = uploadName(name, o.now ?? new Date());
  if (agent === EXTERNAL) {
    // Inside the external agent's working folder, where it may read, and not seen by git.
    const git = join(repoPath, '.git');
    if (!(await lstat(git).catch(() => null))?.isDirectory()) throw new MinionsError('PRECONDITION', 'The project folder has no .git folder to keep the file in.');
    const dir = join(git, 'minions-uploads');
    await ensureRealDir(dir);
    const path = join(dir, file);
    const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(data); } finally { await fd.close(); }
    return { path, bytes: data.length };
  }
  const runner = o.runner ?? run;
  if (!(await boxState(projectId, runner))?.running) throw new MinionsError('PRECONDITION', 'The box is not running.', 'Start the box first.');
  // Written by a process in the container: a link the box made can only lead inside the box.
  const path = `${BOX_UPLOADS}/${file}`;
  await runner('docker', ['exec', '-i', containerName(projectId), 'sh', '-c', 'mkdir -p "$1" && set -C && base64 -d > "$1/$2"', 'sh', BOX_UPLOADS, file],
    { input: data.toString('base64'), timeoutMs: 120_000 });
  return { path, bytes: data.length };
}
