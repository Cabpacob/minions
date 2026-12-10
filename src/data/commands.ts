import type { Command } from 'commander';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { emit } from '../core/output.js';
import { boxGit, boxState } from '../box/box.js';
import { projectForPath } from '../host/registry.js';
import { MinionsError } from '../core/errors.js';
import { dataRestore } from './restore.js';
import { stagedSecrets } from './staged.js';
import { maskOutputHook } from './tool-output.js';
import { dataInit, dataStatus, dataSync } from './sync.js';

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : 'none');

export function register(program: Command): void {
  const data = program.command('data')
    .description('The project\'s private data repository: snapshots of the box with secrets masked (docs/design/boxes.md)');

  data.command('init')
    .description('Create the private GitHub repository <repo>-data (or check an existing one is private) and the local data git dir')
    .option('--dry-run', 'only check, create nothing')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await dataInit(ref.projectId, ref.repoPath, { dryRun });
      emit(r, { json, human: () => `${r.repository}: ${r.created ? (dryRun ? 'would be created (private)' : 'created (private)') : 'private'}.\nBox: ${r.boxDir}\nLocal data repository: ${r.gitDir}` });
    }));

  data.command('sync')
    .description('Snapshot the box into the data repository and push it once GitHub confirms the repository is private; a file over 95 MB stops it')
    .option('--no-push', 'only write the local commit')
    .action(action(async (o: { push: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const running = (await boxState(ref.projectId).catch(() => null))?.running;
      const r = await dataSync(ref.projectId, { push: o.push, repoPath: ref.repoPath, ...(running ? { inBox: boxGit(ref.projectId) } : {}) });
      emit(r, {
        json,
        human: () => `${r.changed ? 'New snapshot' : 'No change since'} ${short(r.commit)}: ${r.files} files, ${r.read} read, ${r.masked} with masked secrets, `
          + `${r.secretFiles} secret files kept as templates, ${r.excluded} excluded paths left out${r.unreadable ? `, ${r.unreadable} unreadable` : ''}.`
          + (r.repos ? `\nRepositories in the box: ${r.repos.repos}, ${r.repos.updated.length} with new commits saved${r.repos.held.map((h) => `\n  held back: ${h.path}: ${h.reason}`).join('')}` : '')
          + (r.pushed ? `\nPushed to ${r.repository}.` : '\nNot pushed (--no-push).')
          + (r.code ? `\nBox branches ${r.code.pushed ? 'pushed to' : 'not pushed to'} ${r.code.repository}${r.code.note ? `: ${r.code.note}` : ''}.` : '')
          + (r.checkout?.updated ? `\nThis checkout was moved forward to the box's ${r.checkout.branch}.` : r.checkout?.note ? `\nThis checkout was left as it is: ${r.checkout.note}.` : ''),
      });
    }));

  data.command('restore')
    .description('Rebuild an empty box from the data repository, fetched from GitHub first; names the secrets to enter again')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await dataRestore(ref.projectId, { repoPath: ref.repoPath });
      emit(r, {
        json,
        human: () => `Restored ${r.files} files of snapshot ${short(r.commit)} to ${r.boxDir}.${r.repos.length ? `\nRepositories rebuilt with their commits: ${r.repos.join(', ')}` : ''}${r.external ? '\nThe external agent has its memory and dialogs back.' : ''}`
          + (r.secrets.length ? `\nEnter these secrets again (the files hold keys without values):\n${r.secrets.map((p) => `  ${p}`).join('\n')}` : ''),
      });
    }));

  data.command('check-staged')
    .description('Inside the box, as a git pre-commit hook: refuse the commit when a staged file holds a secret value named by the box\'s secret files')
    .action(action(async (_o: unknown, cmd: Command) => {
      const { json } = globalOpts(cmd);
      const hit = await stagedSecrets(process.cwd(), [process.env.HOME ?? '/home/agent', '/workspace']);
      if (hit.length) throw new MinionsError('POLICY_DENIED', `These staged files hold a secret value: ${hit.join(', ')}.`, 'Take the value out (read it from the environment or a secret file instead), then commit again.');
      emit({ ok: true }, { json, human: () => '' });
    }));

  data.command('mask-output')
    .description('Inside the box, as a Claude Code PostToolUse hook: mask secrets in a tool\'s output before the model sees it')
    .action(async () => {
      // A hook must never break the tool call it follows: any failure means "no change".
      try {
        let stdin = '';
        for await (const chunk of process.stdin) stdin += chunk;
        const out = await maskOutputHook(stdin);
        if (out) process.stdout.write(`${out}\n`);
      } catch { /* no change */ }
    });

  data.command('status')
    .description('Show the data repository, its visibility on GitHub, the last sync and what it left out, by rule')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const s = await dataStatus(ref.projectId);
      emit(s, {
        json,
        human: () => [
          `Repository: ${s.repository ?? 'none (run `minions data init`)'} (${s.visibility})`,
          `Local snapshot: ${short(s.local)}${s.local ? (s.pushed ? ', pushed' : ', not pushed') : ''}`,
          `Last sync: ${s.last ? `${s.last.at}${s.last.error ? ` failed: ${s.last.error.message}` : ''}` : 'never'}`,
          ...(s.last?.repos?.held ?? []).map((h) => `Held back: ${h.path}: ${h.reason}`),
          `Box: ${s.boxDir}`,
          ...Object.entries(s.last?.leftOut ?? {}).map(([why, l], i) => `${i ? '' : 'Left out of the last snapshot:\n'}  ${why} (${l.count}): ${l.paths.slice(0, 5).join(', ')}${l.count > 5 ? ', …' : ''}`),
        ].join('\n'),
      });
    }));
}
