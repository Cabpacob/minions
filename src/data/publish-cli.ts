// `minions box publish`: the review of a publication in a terminal (docs/design/boxes.md, layer 3). Every new file
// is asked about on its own; the answers come from the keyboard only.
import type { Command } from 'commander';
import { saveBox } from '../box/save.js';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { emit } from '../core/output.js';
import { projectForPath } from '../host/registry.js';
import { readlineIO } from '../host/wizard.js';
import { publish, publishDiff, publishPlan, type PublishFile } from './publish.js';

// File names and file contents come from the box: on the terminal they are text, never commands to it.
const shown = (text: string) => text.split('\n').map(displayText).join('\n');

export function registerPublish(box: Command): void {
  box.command('publish')
    .description('Review what the box has that the public main repository does not, and publish the files you say yes to as one commit. Needs a terminal: every new file is asked about on its own')
    .option('--branch <name>', 'the branch to publish (default: the checked-out one)')
    .action(action(async (o: { branch?: string }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (json || !process.stdin.isTTY) throw new MinionsError('PRECONDITION', 'A publication is approved by a person at a terminal.', 'Run `minions box publish` yourself, or use Publish in the web UI.');
      const ref = await projectForPath(process.cwd());
      await saveBox(ref.projectId, ref.repoPath, { push: false }).catch(() => undefined);
      const plan = await publishPlan(ref.projectId, ref.repoPath, o.branch ? { branch: o.branch } : {});
      const io = readlineIO();
      try {
        const yes = async (question: string, f?: PublishFile): Promise<boolean> => {
          for (;;) {
            const a = (await io.ask(`${question} (y/N${f ? '/d to read it' : ''})`, 'N')).toLowerCase();
            if (a !== 'd' || !f) return a === 'y' || a === 'yes';
            io.info(shown(await publishDiff(ref.projectId, { base: plan.base, source: plan.source, path: f.path })) || '(no text to show)');
          }
        };
        io.info(`${plan.repository} (${plan.visibility}), branch ${plan.branch}: ${plan.files.length} file${plan.files.length === 1 ? '' : 's'} differ from what is public.`);
        if (!plan.files.length) return;
        for (const f of plan.files.filter((x) => x.kept)) io.info(`  stays private: ${shown(f.path)} (${f.kept})`);
        const open = plan.files.filter((x) => !x.kept);
        const paths: string[] = [], notSecret: string[] = [];
        const take = async (f: PublishFile) => {
          if (f.suspect) {
            if (!(await yes(f.binary ? `  ${shown(f.path)} is binary: what is in it cannot be shown. Do you know that it holds no secret?` : `  ${shown(f.path)} looks like it holds a token or a password. Is it none?`, f))) return;
            notSecret.push(f.path);
          }
          paths.push(f.path);
        };
        for (const f of open.filter((x) => x.status === 'new')) if (await yes(`Publish the new file ${shown(f.path)}?`, f)) await take(f);
        const changes = open.filter((x) => x.status !== 'new');
        if (changes.length) {
          for (const f of changes) io.info(`  ${f.status}: ${shown(f.path)}`);
          if (await yes(`Publish these ${changes.length} change${changes.length === 1 ? '' : 's'} to files that are public already?`)) for (const f of changes) await take(f);
        }
        if (!paths.length) { io.info('Nothing was published.'); return; }
        const message = await io.ask('Commit message', '');
        const r = await publish(ref.projectId, ref.repoPath, { branch: plan.branch, base: plan.base, source: plan.source, paths, notSecret, message });
        emit(r, { json, human: () => `Published ${r.published} file${r.published === 1 ? '' : 's'} to ${r.repository} as ${r.commit.slice(0, 10)} on ${r.branch}; ${r.left} stay${r.left === 1 ? 's' : ''} private.` });
      } finally {
        io.close?.();
      }
    }));
}
