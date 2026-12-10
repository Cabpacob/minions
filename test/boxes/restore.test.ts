import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectPaths } from '../../src/core/paths.js';
import { dataRestore } from '../../src/data/restore.js';
import { snapshot } from '../../src/data/snapshot.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
let home: string, box: string, gitDir: string;
const put = (rel: string, data: string | Buffer) => { mkdirSync(dirname(join(box, rel)), { recursive: true }); writeFileSync(join(box, rel), data); };

// Every file of a tree as `path -> mode and content`, symlinks as their target.
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  (function walk(rel: string) {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const p = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(root, p));
      if (st.isDirectory()) walk(p);
      else if (st.isSymbolicLink()) out[p] = `link ${readlinkSync(join(root, p))}`;
      else out[p] = `${st.mode & 0o100 ? 'x' : '-'} ${readFileSync(join(root, p)).toString('base64')}`;
    }
  })('');
  return out;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-restore-'));
  process.env.MINIONS_HOME = home;
  box = projectPaths(ID).boxDir;
  gitDir = projectPaths(ID).dataGitDir;
  put('internal/home/.claude/projects/-workspace/s1.jsonl', '{"text":"hello"}\n');
  put('internal/home/notes/привет.md', 'unicode name and text: привет\n');
  put('internal/workspace/app/bin.dat', Buffer.from([0, 1, 2, 255, 13, 10, 0]));
  put('internal/workspace/app/crlf.txt', 'line one\r\nline two\n');
  put('internal/workspace/app/.gitattributes', '* text eol=crlf\n*.dat filter=lfs\n');
  put('internal/workspace/app/run.sh', '#!/bin/sh\n# $Id$\n');
  chmodSync(join(box, 'internal/workspace/app/run.sh'), 0o755);
  symlinkSync('run.sh', join(box, 'internal/workspace/app/link'));
  put('external/claude/history.jsonl', '{}\n');
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('dataRestore', () => {
  it('rebuilds the box byte for byte from its snapshot', async () => {
    await snapshot({ boxDir: box, gitDir });
    const before = tree(box);
    renameSync(box, `${box}.old`);
    const r = await dataRestore(ID);
    expect(r.files).toBe(Object.keys(before).length);
    expect(tree(box)).toEqual(before);
  });

  it('brings secret files back as templates, drops the Claude login file and names what to enter again', async () => {
    put('internal/workspace/app/.env', 'API_TOKEN=abcdefgh12345678\n');
    put('internal/home/.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: 'tok-12345678' } }));
    await snapshot({ boxDir: box, gitDir });
    renameSync(box, `${box}.old`);
    const r = await dataRestore(ID);
    expect(r.secrets.sort()).toEqual(['internal/home/.claude/.credentials.json', 'internal/workspace/app/.env']);
    expect(readFileSync(join(box, 'internal/workspace/app/.env'), 'utf8')).toBe('API_TOKEN=[REDACTED]\n');
    expect(() => lstatSync(join(box, 'internal/home/.claude/.credentials.json'))).toThrow();
  });

  it('fetches the snapshot from the remote on a machine that has none', async () => {
    await snapshot({ boxDir: box, gitDir });
    const before = tree(box);
    const remote = join(home, 'remote.git');
    execFileSync('git', ['clone', '--quiet', '--bare', gitDir, remote]);
    rmSync(box, { recursive: true });
    rmSync(gitDir, { recursive: true });
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', gitDir]);
    execFileSync('git', ['--git-dir', gitDir, 'remote', 'add', 'origin', remote]);
    await dataRestore(ID);
    expect(tree(box)).toEqual(before);
  });

  it('refuses a box that is not empty, and a repository without a snapshot', async () => {
    await expect(dataRestore(ID)).rejects.toMatchObject({ code: 'CONFLICT' });
    rmSync(box, { recursive: true });
    await expect(dataRestore(ID)).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});
