import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { boxDown, boxUp, containerName, runArgs } from '../../src/box/box.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const no: RunResult = { code: 1, stdout: '', stderr: 'no such object' };

let home: string, root: string, repo: string;
let calls: string[][];
let state: { docker: boolean; images: Set<string>; container: string | null };
const runner: Runner = async (_cmd, args) => {
  calls.push(args);
  const [a, b] = args;
  if (a === 'version') return state.docker ? ok('29.0') : no;
  if (a === 'image' && b === 'inspect') return state.images.has(args.at(-1)!) ? ok('sha') : no;
  if (a === 'build') { state.images.add(args[args.indexOf('--tag') + 1]!); return ok(); }
  if (a === 'container' && b === 'inspect') return state.container ? ok(`${state.container}\n`) : no;
  if (a === 'run') state.container = `true ${args.at(-1)} ${args.find((x) => x.startsWith('minions.box='))?.slice('minions.box='.length) ?? ''}`.trim();
  if (a === 'rm') state.container = null;
  return ok();
};
const did = (verb: string) => calls.filter((c) => c[0] === verb);
const deps = () => ({ runner, root, uid: 1234, gid: 1235 });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-box-'));
  process.env.MINIONS_HOME = join(home, 'home');
  root = join(home, 'pkg');
  repo = join(home, 'repo');
  mkdirSync(join(root, 'docker', 'box'), { recursive: true });
  mkdirSync(join(root, 'dist'));
  mkdirSync(join(repo, '.minions'), { recursive: true });
  writeFileSync(join(root, 'docker', 'box', 'Dockerfile'), 'FROM scratch\n');
  for (const f of ['tmux.conf', 'managed-settings.json', 'mcp.json', 'agent-instructions.md', 'host-browser']) writeFileSync(join(root, 'docker', 'box', f), '');
  mkdirSync(join(root, 'docker', 'box', 'git-hooks'));
  for (const f of ['pre-commit', 'forward']) writeFileSync(join(root, 'docker', 'box', 'git-hooks', f), '');
  writeFileSync(join(root, 'dist', 'cli.js'), '// cli\n');
  calls = [];
  state = { docker: true, images: new Set(), container: null };
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('runArgs', () => {
  it('locks the container down and mounts only the box', () => {
    const args = runArgs({ name: 'n', image: 'img', boxDir: '/b', uid: 1, gid: 2 });
    for (const flag of ['--read-only', '--init', 'no-new-privileges']) expect(args).toContain(flag);
    expect(args.join(' ')).toContain('--cap-drop ALL');
    expect(args.join(' ')).toContain('--user 1:2');
    const mounts = args.filter((a) => a.startsWith('type=bind'));
    expect(mounts).toHaveLength(5);
    expect(mounts.every((m) => m.includes('source=/b/'))).toBe(true);
    for (const flag of ['--privileged', '--pid', '--network', '--volume']) expect(args).not.toContain(flag);
    expect(args.join(' ')).not.toContain('docker.sock');
    expect(args.at(-1)).toBe('img');
    expect(args.join(' ')).toContain('--memory 6g --cpus 4');
    for (const flag of ['--publish', '--shm-size', '--label']) expect(args).not.toContain(flag);
  });

  it('applies the project\'s settings: limits, loopback ports and one more path for the clone', () => {
    const args = runArgs({ name: 'n', image: 'img', boxDir: '/b', uid: 1, gid: 2, config: { repo: '/app', ports: [3000, 8080], memory: '12g', cpus: 8, shm: '1g' } });
    expect(args.join(' ')).toContain('--memory 12g --cpus 8');
    expect(args.join(' ')).toContain('--shm-size 1g');
    expect(args.filter((a, i) => args[i - 1] === '--publish')).toEqual(['127.0.0.1:3000:3000', '127.0.0.1:8080:8080']);
    expect(args).toContain('type=bind,source=/b/internal/workspace/repo,target=/app');
    expect(args.filter((a) => a.startsWith('type=bind')).every((m) => m.includes('source=/b/'))).toBe(true);
    for (const flag of ['--read-only', '--init', 'no-new-privileges']) expect(args).toContain(flag);
    expect(args.at(-1)).toBe('img');
  });
});

describe('boxUp', () => {
  it('builds the box image once, prepares the box and starts the container', async () => {
    const r = await boxUp(ID, repo, deps());
    expect(r).toMatchObject({ name: containerName(ID), started: true });
    expect(did('build')).toHaveLength(1);
    expect(did('run')).toHaveLength(1);
    const box = projectPaths(ID).boxDir;
    expect(readFileSync(join(box, 'etc', 'passwd'), 'utf8')).toContain('agent:x:1234:1235::/home/agent:');
    calls = [];
    expect(await boxUp(ID, repo, deps())).toMatchObject({ started: false });
    expect(did('build')).toHaveLength(0);
    expect(did('run')).toHaveLength(0);
  });

  it('builds the project Dockerfile on top and replaces a container on another image', async () => {
    const first = await boxUp(ID, repo, deps());
    writeFileSync(join(repo, '.minions', 'Dockerfile'), 'FROM minions-box\nRUN true\n');
    calls = [];
    const second = await boxUp(ID, repo, deps());
    expect(second.image).not.toBe(first.image);
    expect(second.image.startsWith('minions-box-3f2b8c1e:')).toBe(true);
    expect(did('build')).toEqual([expect.arrayContaining(['--file', join(repo, '.minions', 'Dockerfile'), join(repo, '.minions')])]);
    // `FROM minions-box` is this build's box image by name, not whatever a moving tag points at.
    expect(did('build')[0]).toEqual(expect.arrayContaining(['--build-context', `minions-box=docker-image://${first.image}`]));
    expect(did('tag')).toHaveLength(0);
    expect(did('rm')).toHaveLength(1);
    expect(did('run')).toHaveLength(1);
  });

  it('builds the project image again when any file next to its Dockerfile changes, and not for box.json', async () => {
    writeFileSync(join(repo, '.minions', 'Dockerfile'), 'FROM minions-box\nCOPY mcp.json /etc/minions/mcp.json\n');
    writeFileSync(join(repo, '.minions', 'mcp.json'), '{"mcpServers":{}}');
    const first = await boxUp(ID, repo, deps());
    calls = [];
    expect(await boxUp(ID, repo, deps())).toMatchObject({ started: false, image: first.image });
    writeFileSync(join(repo, '.minions', 'mcp.json'), '{"mcpServers":{"x":{"command":"x"}}}');
    const second = await boxUp(ID, repo, deps());
    expect(second).toMatchObject({ started: true });
    expect(second.image).not.toBe(first.image);
    expect(did('build')).toHaveLength(1);
    mkdirSync(join(repo, '.minions', 'files'));
    writeFileSync(join(repo, '.minions', 'files', 'start'), '#!/bin/sh\n');
    expect((await boxUp(ID, repo, deps())).image).not.toBe(second.image);
    calls = [];
    writeFileSync(join(repo, '.minions', 'box.json'), '{"memory":"7g"}');
    const third = await boxUp(ID, repo, deps());
    expect(third).toMatchObject({ started: true });
    expect(did('build')).toHaveLength(0);
  });

  it('rebuilds without the cache on request', async () => {
    await boxUp(ID, repo, deps());
    calls = [];
    expect(await boxUp(ID, repo, { ...deps(), rebuild: true })).toMatchObject({ started: true });
    expect(did('build')).toEqual([expect.arrayContaining(['--no-cache'])]);
  });

  it('starts a new container when .minions/box.json changes, and only then', async () => {
    writeFileSync(join(repo, '.minions', 'box.json'), '{"repo":"/app","ports":[8080]}');
    expect(await boxUp(ID, repo, deps())).toMatchObject({ started: true });
    expect(did('run')[0]).toEqual(expect.arrayContaining(['--publish', '127.0.0.1:8080:8080', `type=bind,source=${join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo')},target=/app`]));
    // Docker refuses a bind mount whose source is missing.
    expect(existsSync(join(projectPaths(ID).boxDir, 'internal', 'workspace', 'repo'))).toBe(true);
    expect(JSON.parse(readFileSync(join(projectPaths(ID).boxDir, 'internal', 'home', '.claude.json'), 'utf8')).projects['/app']).toEqual({ hasTrustDialogAccepted: true });
    calls = [];
    expect(await boxUp(ID, repo, deps())).toMatchObject({ started: false });
    expect(did('run')).toHaveLength(0);
    writeFileSync(join(repo, '.minions', 'box.json'), '{"repo":"/app","ports":[8080],"memory":"12g"}');
    expect(await boxUp(ID, repo, deps())).toMatchObject({ started: true });
    expect(did('rm')).toHaveLength(1);
    expect(did('run')[0]!.join(' ')).toContain('--memory 12g');
    rmSync(join(repo, '.minions', 'box.json'));
    calls = [];
    expect(await boxUp(ID, repo, deps())).toMatchObject({ started: true });
    expect(did('run')[0]!.join(' ')).toContain('--memory 6g');
  });

  it('refuses a box.json it does not understand before it builds or starts anything', async () => {
    writeFileSync(join(repo, '.minions', 'box.json'), '{"repo":"/etc"}');
    await expect(boxUp(ID, repo, deps())).rejects.toMatchObject({ code: 'PRECONDITION' });
    expect(did('build')).toHaveLength(0);
    expect(did('run')).toHaveLength(0);
  });

  it('says so when Docker is not reachable', async () => {
    state.docker = false;
    await expect(boxUp(ID, repo, deps())).rejects.toMatchObject({ code: 'DOCKER_UNAVAILABLE' });
    expect(did('run')).toHaveLength(0);
  });
});

describe('boxDown', () => {
  it('stops and removes the container and keeps the box directory', async () => {
    await boxUp(ID, repo, deps());
    calls = [];
    expect(await boxDown(ID, { runner })).toMatchObject({ stopped: true });
    expect(did('stop')).toHaveLength(1);
    expect(did('rm')).toHaveLength(1);
    expect(readFileSync(join(projectPaths(ID).boxDir, 'etc', 'group'), 'utf8')).toContain('agent:x:1235:');
    expect(await boxDown(ID, { runner })).toMatchObject({ stopped: false });
  });
});
