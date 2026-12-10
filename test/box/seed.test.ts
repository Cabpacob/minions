import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunResult } from '../../src/core/exec.js';
import { seedHome, seedRepo } from '../../src/box/seed.js';

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
let box: string;
let calls: string[][];
let git: Record<string, RunResult>;
const runner: Runner = async (cmd, args) => {
  calls.push([cmd, ...args]);
  if (cmd === 'git') for (const [key, r] of Object.entries(git)) if (args.join(' ').includes(key)) return r;
  return ok();
};

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), 'minions-seed-'));
  mkdirSync(join(box, 'internal', 'tmp'), { recursive: true });
  calls = [];
  git = { 'config user.name': ok('Ada\n'), 'config user.email': ok('ada@example.com\n'), 'symbolic-ref': ok('main\n'),
    'remote get-url origin': ok('https://x-access-token:secret-value@github.com/ada/app.git\n') };
});
afterEach(() => rmSync(box, { recursive: true, force: true }));

describe('seedHome', () => {
  it('writes the git identity and container settings for Claude Code, once', async () => {
    await seedHome(box, '/repo', runner);
    const home = join(box, 'internal', 'home');
    expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toContain('name = Ada\n\temail = ada@example.com');
    expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))).toMatchObject({ skipDangerousModePermissionPrompt: true, permissions: { defaultMode: 'bypassPermissions' } });
    expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).projects['/workspace/repo']).toEqual({ hasTrustDialogAccepted: true });
    writeFileSync(join(home, '.claude.json'), '{"kept":true}');
    await seedHome(box, '/repo', runner);
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe('{"kept":true}');
  });
});

describe('seedRepo', () => {
  it('clones the checkout through a bundle and names GitHub as origin without the URL\'s credential', async () => {
    expect(await seedRepo(box, '/repo', 'box-1', runner)).toEqual({ seeded: true, branch: 'main' });
    expect(calls).toContainEqual(['git', '-C', '/repo', 'bundle', 'create', join(box, 'internal', 'tmp', 'minions-seed.bundle'), '--branches', '--tags', 'HEAD']);
    expect(calls).toContainEqual(['docker', 'exec', 'box-1', 'git', 'clone', '--quiet', '--branch', 'main', '/tmp/minions-seed.bundle', '/workspace/repo']);
    expect(calls).toContainEqual(['docker', 'exec', 'box-1', 'git', '-C', '/workspace/repo', 'remote', 'set-url', 'origin', 'git@github.com:ada/app.git']);
    expect(JSON.stringify(calls)).not.toContain('secret-value@');
  });

  it('leaves an existing clone and an empty checkout alone', async () => {
    mkdirSync(join(box, 'internal', 'workspace', 'repo', '.git'), { recursive: true });
    expect(await seedRepo(box, '/repo', 'box-1', runner)).toEqual({ seeded: false, branch: null });
    rmSync(join(box, 'internal', 'workspace'), { recursive: true });
    git['rev-parse'] = { code: 1, stdout: '', stderr: '' };
    expect(await seedRepo(box, '/repo', 'box-1', runner)).toEqual({ seeded: false, branch: null });
    expect(calls.some((c) => c[0] === 'docker')).toBe(false);
  });
});
