// The node's data syncs (docs/design/boxes.md, step 1.5): every project with a data repository is synced every 30
// minutes, and sooner when an agent's turn or session ended (the box leaves a request file), but not more often
// than every 5 minutes.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { boxGit, boxState } from '../box/box.js';
import { exists, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { dataSync, type SyncRecord } from '../data/sync.js';
import { loadRegistry } from '../host/registry.js';

export const SYNC_EVERY_MS = 30 * 60_000;
export const SYNC_AFTER_REQUEST_MS = 5 * 60_000;
const REQUEST = join('internal', 'tmp', 'minions-sync-request');

export interface LoopDeps { sync?: typeof dataSync; running?: (projectId: string) => Promise<boolean>; now?: () => number }

export async function syncDue(o: LoopDeps = {}): Promise<string[]> {
  const now = (o.now ?? Date.now)();
  const sync = o.sync ?? dataSync;
  const running = o.running ?? (async (id: string) => !!(await boxState(id).catch(() => null))?.running);
  const done: string[] = [];
  for (const [projectId, entry] of Object.entries((await loadRegistry()).projects)) {
    const paths = projectPaths(projectId);
    if (!(await exists(paths.dataGitDir))) continue;
    const last = await readJsonIfExists<SyncRecord>(join(paths.dir, 'minions-sync.json')).catch(() => undefined);
    const age = last ? now - Date.parse(last.at) : Infinity;
    const request = join(paths.boxDir, REQUEST);
    const asked = await exists(request);
    if (age < SYNC_AFTER_REQUEST_MS || (age < SYNC_EVERY_MS && !asked)) continue;
    await rm(request, { force: true });
    // A failure is written to the project's sync record, where `data status` and the UI show it.
    await sync(projectId, { repoPath: entry.repoPath, ...((await running(projectId)) ? { inBox: boxGit(projectId) } : {}) }).catch(() => undefined);
    done.push(projectId);
  }
  return done;
}

export function startSyncLoop(everyMs = 60_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void syncDue().finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
