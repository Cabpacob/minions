import { resolve } from 'node:path';
import type { Command } from 'commander';
import { agentList } from '../box/agents.js';
import { boxState } from '../box/box.js';
import { externalRunning } from '../box/external.js';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { emit } from '../core/output.js';
import { dataStatus } from '../data/sync.js';
import { projectForPath } from '../host/registry.js';
import { readlineIO } from '../host/wizard.js';
import { addRemoteProject } from '../node/commands.js';
import { doctor } from './doctor.js';
import { projectAdd, projectList, projectNew, projectRemove, TEMPLATES } from './project.js';

export function register(program: Command): void {
  const project = program.command('project')
    .description('Projects on this machine: a checkout, its main and private data repositories on GitHub, and its box (docs/design/boxes.md)');

  project.command('new <name>')
    .description('Create a project: a folder with its first commit, the main repository (private unless --public) and the private <name>-data repository on GitHub, the box, and a first data sync')
    .option('--owner <owner>', 'GitHub user or organization (default: your account)')
    .option('--public', 'make the main repository public; its first files then need your approval')
    .option('--template <template>', `box image template: ${TEMPLATES.join(', ')} (default: base)`)
    .option('--no-start', 'do not build the image and start the box')
    .option('--yes', 'take the defaults and approve without asking')
    .option('--dry-run', 'show what would be created')
    .action(action(async (name: string, o: { owner?: string; public?: boolean; template?: string; start: boolean; yes?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      const ask = !o.yes && !json && !!process.stdin.isTTY;
      const io = ask ? readlineIO() : null;
      try {
        const template = o.template ?? (io ? await io.ask(`Box image template (${TEMPLATES.join(', ')})`, 'base') : 'base');
        const isPublic = o.public ?? (io ? /^pub/i.test(await io.ask('Main repository: private or public', 'private')) : false);
        const owner = o.owner ?? (io ? (await io.ask('GitHub owner (empty: your account)', '')) || undefined : undefined);
        const r = await projectNew({
          name, parent: process.cwd(), template, public: isPublic, start: o.start, dryRun, ...(owner ? { owner } : {}),
          approve: async (files) => !!o.yes || (!!io && /^y/i.test(await io.ask(`These files go to the PUBLIC repository:\n${files.map((f) => `  ${f}`).join('\n')}\nPublish them? (y/N)`, 'N'))),
        });
        emit(r, {
          json,
          human: () => (r.dryRun
            ? `Would create ${r.dir} (template ${r.template}), ${r.repository} (${r.visibility}) and ${r.data} (private), then start the box.`
            : `Created ${r.dir}: ${r.done.join('; ')}.\nNext: \`cd ${name}\`, \`minions agent new\`, \`minions agent attach agent-1\` and /login once.`),
        });
      } finally { io?.close?.(); }
    }));

  project.command('add <target>')
    .description('Add an existing project: a folder here, or a GitHub repository (URL or owner/name) that is cloned first. Sets up the private data repository and, on a machine without a box, restores the box it holds')
    .option('--no-restore', 'do not restore the box from the data repository')
    .option('--no-start', 'do not start the box')
    .option('--machine <name>', 'show a project of a paired machine here instead: <target> is its name there')
    .action(action(async (target: string, o: { restore: boolean; start: boolean; machine?: string }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (o.machine) {
        const shown = await addRemoteProject(o.machine, target);
        emit(shown, { json, human: () => `${shown.project} of ${shown.machine} is shown in this machine's web UI. It stays on ${shown.machine}; this node only passes your work on.` });
        return;
      }
      const r = await projectAdd({ target, parent: process.cwd(), restore: o.restore, start: o.start });
      emit(r, {
        json,
        human: () => [`Added ${r.dir}${r.cloned ? ' (cloned)' : ''}; data repository ${r.data}${r.dataCreated ? ' created' : ''}.`,
          ...(r.restored ? [`Restored the box: ${r.restored.files} files${r.restored.repos.length ? `, repositories ${r.restored.repos.join(', ')}` : ''}.`,
            ...(r.restored.secrets.length ? [`Enter these secrets again:\n${r.restored.secrets.map((s) => `  ${s}`).join('\n')}`] : [])] : []),
          r.started ? 'The box is up.' : 'Start the box with `minions box up`.'].join('\n'),
      });
    }));

  project.command('list')
    .description('List the projects of this machine with the state of each box and its last data sync')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const r = await projectList();
      emit(r, { json, human: () => (r.length ? r.map((p) => `${p.name}  box ${p.box}  last sync ${p.lastSync ?? 'never'}${p.syncError ? ' (failed)' : ''}  ${p.path}`).join('\n') : 'No projects. Create one with `minions project new <name>`.') });
    }));

  project.command('status')
    .description('Show this project: its box, its agents and its data repository')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const state = await boxState(ref.projectId).catch(() => null);
      const r = { path: ref.repoPath, box: state ? (state.running ? 'running' : 'stopped') : 'none', external: await externalRunning(ref.projectId), agents: await agentList(ref.projectId).catch(() => []), data: await dataStatus(ref.projectId) };
      emit(r, {
        json,
        human: () => [`Project ${r.path}`, `Box: ${r.box}`, `External agent: ${r.external ? 'running' : 'stopped'}`,
          `Internal agents: ${r.agents.map((a) => `${a.name} (${a.running ? 'running' : 'stopped'})`).join(', ') || 'none'}`,
          `Data: ${r.data.repository ?? 'not set up'} (${r.data.visibility}), last sync ${r.data.last?.at ?? 'never'}${r.data.last?.error ? ` failed: ${r.data.last.error.message}` : ''}`].join('\n'),
      });
    }));

  project.command('remove [path]')
    .description('Stop the project\'s box and agents and forget the project on this machine; the checkout and the GitHub repositories stay')
    .option('--delete-data', 'also delete the box and the local data repository of this machine')
    .action(action(async (path: string | undefined, o: { deleteData?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(resolve(path ?? '.'));
      const r = await projectRemove(ref.projectId, { deleteData: !!o.deleteData });
      emit(r, { json, human: () => `Removed ${ref.repoPath} from this machine.${r.kept ? ` Its box and data stay in ${r.kept}.` : ''}` });
    }));

  project.command('doctor')
    .description('Check what boxes need on this machine (Docker, tmux, sandbox tools, gh, SSH to GitHub) and, inside a project, its box, data repository, last sync and Claude login')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd()).catch(() => null);
      const checks = await doctor(ref?.projectId ?? null);
      emit(checks, { json, human: () => checks.map((c) => `[${c.ok ? 'ok  ' : 'FAIL'}] ${c.name}: ${c.detail}${c.hint ? `\n       hint: ${c.hint}` : ''}`).join('\n') });
      if (checks.some((c) => !c.ok) && !json) throw new MinionsError('PRECONDITION', 'Some checks failed.', 'Follow the hints above.');
    }));
}
