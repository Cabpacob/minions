import type { Command } from 'commander';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { emit } from '../core/output.js';
import { projectPaths } from '../core/paths.js';
import { dataSync } from '../data/sync.js';
import { exists } from '../core/fsutil.js';
import { projectForPath } from '../host/registry.js';
import { boxDown, boxState, boxUp, containerName } from './box.js';

export function register(program: Command): void {
  const box = program.command('box')
    .description('The project\'s container: its own image, a read-only root, everything writable in the box directory (docs/design/boxes.md)');

  for (const [name, rebuild, description] of [
    ['up', false, 'Build the image when it is missing and start the container (no change when it already runs on the current image)'],
    ['rebuild', true, 'Build the box image and the project\'s .minions/Dockerfile again without the cache and start a fresh container'],
  ] as const) {
    box.command(name).description(description).action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await boxUp(ref.projectId, ref.repoPath, { rebuild });
      emit(r, { json, human: () => `${r.name}: ${r.started ? 'started' : 'already running'} on ${r.image}.${r.seeded ? '\nThe project was cloned into the box at /workspace/repo.' : ''}` });
    }));
  }

  box.command('down')
    .description('Stop and remove the container, then sync the data repository when one is set up; the box directory stays')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await boxDown(ref.projectId);
      let sync: string | undefined;
      if (await exists(projectPaths(ref.projectId).dataGitDir)) {
        sync = await dataSync(ref.projectId).then((s) => `data synced${s.pushed ? ' and pushed' : ''}`, (e: Error) => `data sync failed: ${e.message}`);
      }
      emit({ ...r, sync }, { json, human: () => `${r.name}: ${r.stopped ? 'stopped' : 'was not running'}${sync ? `; ${sync}` : ''}.` });
    }));

  box.command('status')
    .description('Show whether the container runs and on which image')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const s = await boxState(ref.projectId);
      const r = { name: containerName(ref.projectId), state: s ? (s.running ? 'running' : 'stopped') : 'missing', image: s?.image ?? null, boxDir: projectPaths(ref.projectId).boxDir };
      emit(r, { json, human: () => `${r.name}: ${r.state}${r.image ? ` on ${r.image}` : ''}\nBox: ${r.boxDir}` });
    }));
}
