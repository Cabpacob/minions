// The box of a project: its image and its container (docs/design/boxes.md, "Architecture"). Everything the
// container can write is bind-mounted from box/internal; its root filesystem is read-only.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { sha256 } from '../core/fsutil.js';
import { packageRoot, projectPaths, shortId } from '../core/paths.js';
import type { BoxGit } from '../data/repos.js';
import { configStamp, readBoxConfig, type BoxConfig } from './config.js';
import { seedHome, seedRepo } from './seed.js';

export interface BoxDeps { runner?: Runner; uid?: number; gid?: number; root?: string }
export type BoxState = { running: boolean; image: string; config: string } | null;

const BASE = 'minions-box';
const CONFIG_LABEL = 'minions.box';
const BUILD_TIMEOUT_MS = 30 * 60_000;
export const containerName = (projectId: string) => `${BASE}-${shortId(projectId)}`;

export function runArgs(o: { name: string; image: string; boxDir: string; uid: number; gid: number; config?: BoxConfig }): string[] {
  const bind = (source: string, target: string, readonly = false) => ['--mount', `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`];
  const c = o.config ?? {};
  const stamp = configStamp(c);
  return ['run', '--detach', '--name', o.name, '--init', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', `${o.uid}:${o.gid}`, '--pids-limit', '2048', '--memory', c.memory ?? '6g', '--cpus', String(c.cpus ?? 4), '--restart', 'unless-stopped',
    ...(c.shm ? ['--shm-size', c.shm] : []),
    // A port of the box is reachable from this machine only.
    ...(c.ports ?? []).flatMap((p) => ['--publish', `127.0.0.1:${p}:${p}`]),
    ...(stamp ? ['--label', `${CONFIG_LABEL}=${stamp}`] : []),
    ...bind(join(o.boxDir, 'internal', 'home'), '/home/agent'), ...bind(join(o.boxDir, 'internal', 'workspace'), '/workspace'),
    ...bind(join(o.boxDir, 'internal', 'tmp'), '/tmp'),
    ...(c.repo ? bind(join(o.boxDir, 'internal', 'workspace', 'repo'), c.repo) : []),
    ...bind(join(o.boxDir, 'etc', 'passwd'), '/etc/passwd', true), ...bind(join(o.boxDir, 'etc', 'group'), '/etc/group', true),
    o.image];
}

// passwd and group give the owner's uid the name `agent` inside the container, whatever that uid is.
async function ensureBoxDirs(boxDir: string, uid: number, gid: number, repo: boolean): Promise<void> {
  // The clone's folder must be there before the container when it is mounted at a path of its own.
  for (const d of ['internal/home', 'internal/workspace', 'internal/tmp', 'etc', ...(repo ? ['internal/workspace/repo'] : [])]) await mkdir(join(boxDir, d), { recursive: true, mode: 0o700 });
  await writeFile(join(boxDir, 'etc', 'passwd'), `root:x:0:0:root:/root:/bin/sh\nagent:x:${uid}:${gid}::/home/agent:/bin/bash\n`);
  await writeFile(join(boxDir, 'etc', 'group'), `root:x:0:\nagent:x:${gid}:\n`);
}

async function requireDocker(runner: Runner): Promise<void> {
  const r = await runner('docker', ['version', '--format', '{{.Server.Version}}'], { allowFailure: true, timeoutMs: 20_000 }).catch(() => null);
  if (!r || r.code !== 0) throw new MinionsError('DOCKER_UNAVAILABLE', 'Docker is not reachable.', 'Start Docker (`sudo systemctl start docker`) and check that your user may use it (`docker version`).');
}

const hasImage = async (tag: string, runner: Runner) => (await runner('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], { allowFailure: true })).code === 0;

async function baseTag(root: string): Promise<string> {
  const files = ['docker/box/Dockerfile', 'docker/box/tmux.conf', 'docker/box/managed-settings.json', 'docker/box/mcp.json', 'docker/box/agent-instructions.md', 'docker/box/host-browser', 'docker/box/git-hooks/pre-commit', 'docker/box/git-hooks/forward', 'dist/cli.js'];
  const stamp = sha256(Buffer.concat(await Promise.all(files.map((f) => readFile(join(root, f))))));
  return `${BASE}:${stamp.slice(0, 12)}`;
}

// Every file the project's image is built from: the Dockerfile and what it may copy from the folder next to it.
// box.json is not among them: it is for the container, not for the image.
async function contextStamp(dir: string): Promise<string> {
  const names = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name))).filter((n) => n !== 'box.json').sort();
  const parts: string[] = [];
  for (const n of names) parts.push(n, sha256(await readFile(join(dir, n))));
  return parts.join('\n');
}

// The project's `.minions/Dockerfile` on top of the box image, or the box image itself; built when missing.
export async function ensureImage(projectId: string, repoPath: string, o: BoxDeps & { rebuild?: boolean } = {}): Promise<string> {
  const runner = o.runner ?? run;
  const root = o.root ?? packageRoot();
  const fresh = o.rebuild ? ['--no-cache'] : [];
  const base = await baseTag(root);
  if (o.rebuild || !(await hasImage(base, runner))) {
    await runner('docker', ['build', '--quiet', ...fresh, '--file', join(root, 'docker', 'box', 'Dockerfile'), '--tag', base, root], { timeoutMs: BUILD_TIMEOUT_MS });
  }
  const file = join(repoPath, '.minions', 'Dockerfile');
  if (!existsSync(file)) return base;
  const tag = `${BASE}-${shortId(projectId)}:${sha256(base + (await contextStamp(join(repoPath, '.minions')))).slice(0, 12)}`;
  if (o.rebuild || !(await hasImage(tag, runner))) {
    // A project Dockerfile says `FROM minions-box`, and the build is told which image that is. A tag that moves
    // would not do: a build that starts while another one runs gets the image the tag named when that one started.
    await runner('docker', ['build', '--quiet', ...fresh, '--build-context', `${BASE}=docker-image://${base}`, '--file', file, '--tag', tag, join(repoPath, '.minions')], { timeoutMs: BUILD_TIMEOUT_MS });
  }
  return tag;
}

export async function boxState(projectId: string, runner: Runner = run): Promise<BoxState> {
  const r = await runner('docker', ['container', 'inspect', '--format', `{{.State.Running}} {{.Config.Image}} {{index .Config.Labels "${CONFIG_LABEL}"}}`, containerName(projectId)], { allowFailure: true });
  if (r.code !== 0) return null;
  const [running, image, ...config] = r.stdout.trim().split(' ');
  return { running: running === 'true', image: image ?? '', config: config.join(' ') };
}

// Whether Claude Code in the box has this file in its own folder: the box is asked, since a project's image may
// move that folder (CLAUDE_CONFIG_DIR).
export const claudeHas = async (projectId: string, file: string, runner: Runner = run): Promise<boolean> =>
  (await runner('docker', ['exec', containerName(projectId), 'sh', '-c', 'test -f "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/$0"', file], { allowFailure: true })).code === 0;

export async function boxUp(projectId: string, repoPath: string, o: BoxDeps & { rebuild?: boolean } = {}) {
  const runner = o.runner ?? run;
  await requireDocker(runner);
  const boxDir = projectPaths(projectId).boxDir;
  const name = containerName(projectId);
  const config = await readBoxConfig(repoPath);
  const image = await ensureImage(projectId, repoPath, o);
  const uid = o.uid ?? process.getuid!();
  const gid = o.gid ?? process.getgid!();
  await ensureBoxDirs(boxDir, uid, gid, !!config.repo);
  await seedHome(boxDir, repoPath, runner, config.repo);
  const cur = await boxState(projectId, runner);
  const started = !(cur?.running && cur.image === image && cur.config === configStamp(config) && !o.rebuild);
  if (started) {
    if (cur) await runner('docker', ['rm', '--force', name]);
    await runner('docker', runArgs({ name, image, boxDir, uid, gid, config }));
  }
  const repo = await seedRepo(boxDir, repoPath, name, runner);
  return { name, image, started, seeded: repo.seeded };
}

export async function boxDown(projectId: string, o: BoxDeps = {}) {
  const runner = o.runner ?? run;
  const name = containerName(projectId);
  const cur = await boxState(projectId, runner);
  if (cur?.running) await runner('docker', ['stop', '--time', '10', name], { timeoutMs: 60_000 });
  if (cur) await runner('docker', ['rm', '--force', name]);
  return { name, stopped: !!cur };
}

export const boxGit = (projectId: string, runner: Runner = run): BoxGit =>
  (dir, args) => runner('docker', ['exec', containerName(projectId), 'git', '-C', dir, ...args], { allowFailure: true, timeoutMs: 10 * 60_000 });
