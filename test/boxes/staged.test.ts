import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stagedSecrets } from '../../src/data/staged.js';

const SECRET = ['real-', 'project-', 'secret-0042'].join('');
let tmp: string, home: string, repo: string;
const sh = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { encoding: 'utf8' });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'minions-staged-'));
  home = join(tmp, 'home');
  repo = join(tmp, 'workspace', 'repo');
  mkdirSync(home);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, '.env'), `API_TOKEN=${SECRET}\n`);
  execFileSync('git', ['init', '--quiet', repo]);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('stagedSecrets', () => {
  it('names a staged file that holds a value of a secret file, and only that one', async () => {
    writeFileSync(join(repo, 'ok.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'leak.ts'), `const t = "${SECRET}";\n`);
    writeFileSync(join(repo, 'unstaged.ts'), `const t = "${SECRET}";\n`);
    sh('add', 'ok.ts', 'leak.ts');
    expect(await stagedSecrets(repo, [home, join(tmp, 'workspace')])).toEqual(['leak.ts']);
  });

  it('passes a commit without one, and a box without secret files', async () => {
    writeFileSync(join(repo, 'ok.ts'), 'export const a = 1;\n');
    sh('add', 'ok.ts');
    expect(await stagedSecrets(repo, [home, join(tmp, 'workspace')])).toEqual([]);
    writeFileSync(join(repo, 'leak.ts'), `const t = "${SECRET}";\n`);
    sh('add', 'leak.ts');
    expect(await stagedSecrets(repo, [home])).toEqual([]);
  });
});
