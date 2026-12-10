// One save of a project's box: first what the minions team landed (when the team is on) into the project's clone,
// then the data sync, which also reads the repositories inside the box when the box runs.
import { run, type Runner } from '../core/exec.js';
import { dataSync } from '../data/sync.js';
import { boxGit, boxState } from './box.js';
import { teamPull } from './team.js';

export async function saveBox(projectId: string, repoPath: string, o: { push?: boolean; runner?: Runner } = {}) {
  const runner = o.runner ?? run;
  const running = !!(await boxState(projectId, runner).catch(() => null))?.running;
  if (running) await teamPull(projectId, { runner }).catch(() => false);
  return dataSync(projectId, { repoPath, runner, ...(o.push === false ? { push: false } : {}), ...(running ? { inBox: boxGit(projectId, runner) } : {}) });
}
