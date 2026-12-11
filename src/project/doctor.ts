// `minions project doctor`: what a machine and a project need for boxes to work (docs/design/boxes.md, step 3.5).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { boxState, claudeHas } from '../box/box.js';
import { run, type Runner } from '../core/exec.js';
import { readJsonIfExists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { fullName, parseGithubUrl, visibility } from '../data/github.js';
import { git, type SyncRecord } from '../data/sync.js';

export interface Check { name: string; ok: boolean; detail: string; hint?: string }

export async function doctor(projectId: string | null, o: { runner?: Runner; now?: () => Date } = {}): Promise<Check[]> {
  const runner = o.runner ?? run;
  const out: Check[] = [];
  const tool = async (name: string, cmd: string, args: string[], hint: string, pass = (r: { code: number; stdout: string; stderr: string }) => r.code === 0) => {
    const r = await runner(cmd, args, { allowFailure: true, timeoutMs: 30_000 }).catch(() => ({ code: 127, stdout: '', stderr: '' }));
    const ok = pass(r);
    out.push({ name, ok, detail: ok ? (r.stdout || r.stderr).trim().split('\n')[0] ?? '' : 'not available', ...(ok ? {} : { hint }) });
    return r;
  };
  await tool('docker', 'docker', ['version', '--format', 'Docker {{.Server.Version}}'], 'Install Docker Engine and add your user to the docker group, or start it: `sudo systemctl start docker`.');
  await tool('tmux', 'tmux', ['-V'], 'Install it: `sudo apt install tmux` (the external agent runs in it).');
  await tool('bubblewrap', 'bwrap', ['--version'], 'Install it: `sudo apt install bubblewrap` (the external agent\'s sandbox).');
  await tool('socat', 'socat', ['-V'], 'Install it: `sudo apt install socat` (the external agent\'s sandbox).');
  await tool('claude', 'claude', ['--version'], 'Install Claude Code on this machine for the external agent.');
  const gh = await tool('gh', 'gh', ['auth', 'status'], 'Run `gh auth login`: minions creates and checks repositories through it.');
  if (gh.code === 0) {
    const scopes = /Token scopes: (.*)/.exec(gh.stdout + gh.stderr)?.[1] ?? '';
    out.push({ name: 'gh scopes', ok: /'repo'/.test(scopes), detail: scopes || 'unknown', ...(/'repo'/.test(scopes) ? {} : { hint: 'Run `gh auth refresh -s repo`: creating private repositories needs the repo scope.' }) });
  }
  await tool('ssh to GitHub', 'ssh', ['-o', 'BatchMode=yes', '-T', 'git@github.com'], 'Add an SSH key to GitHub (`ssh -T git@github.com` must greet you): pushes go over SSH.',
    (r) => /successfully authenticated/.test(r.stdout + r.stderr));
  if (!projectId) return out;

  const paths = projectPaths(projectId);
  const state = await boxState(projectId, runner).catch(() => null);
  out.push({ name: 'box', ok: !!state?.running, detail: state ? (state.running ? `running on ${state.image}` : 'stopped') : 'no container', ...(state?.running ? {} : { hint: 'Start it with `minions box up`.' }) });
  const repo = parseGithubUrl((await git(runner, paths.dataGitDir, ['remote', 'get-url', '--push', 'origin'], true)).stdout);
  const seen = repo ? await visibility(repo, runner).catch(() => 'unknown' as const) : 'none';
  out.push({ name: 'data repository', ok: seen === 'private', detail: repo ? `${fullName(repo)} is ${seen}` : 'not set up', ...(seen === 'private' ? {} : { hint: repo ? 'It must be private: nothing is pushed until it is.' : 'Run `minions data init`.' }) });
  const last = await readJsonIfExists<SyncRecord>(join(paths.dir, 'minions-sync.json')).catch(() => undefined);
  const hours = last ? ((o.now ?? (() => new Date()))().getTime() - Date.parse(last.at)) / 3_600_000 : Infinity;
  const fresh = !!last && !last.error && hours < 24;
  out.push({ name: 'last sync', ok: fresh, detail: last ? `${last.at}${last.error ? `, failed: ${last.error.message}` : last.pushed ? ', pushed' : ', not pushed'}` : 'never', ...(fresh ? {} : { hint: 'Run `minions data sync` and read what it says.' }) });
  const loggedIn = state?.running ? await claudeHas(projectId, '.credentials.json', runner) : existsSync(join(paths.boxDir, 'internal', 'home', '.claude', '.credentials.json'));
  out.push({ name: 'Claude login in the box', ok: loggedIn, detail: loggedIn ? 'present' : 'missing', ...(loggedIn ? {} : { hint: 'Create an agent, attach to it and run /login: `minions agent new`, then `minions agent attach agent-1`.' }) });
  return out;
}
