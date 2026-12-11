import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSqlite } from '../../src/runtime/db.js';
import { findRepos } from '../../src/data/repos.js';
import { BRANCH, readExcludes, snapshot } from '../../src/data/snapshot.js';

const tok = (...parts: string[]) => parts.join('');
const TOKEN = tok('sk-ant-', 'oat01-', 'Zq8Wx7Ev6Rc5Tb4Yn3Um2Il1Ok0Pj9');

let root: string, box: string, gitDir: string;
const put = (rel: string, data: string | Buffer) => { mkdirSync(dirname(join(box, rel)), { recursive: true }); writeFileSync(join(box, rel), data); };
const git = (...args: string[]) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tree = () => git('ls-tree', '-r', '--format=%(objectmode) %(path)', BRANCH).trim().split('\n').filter(Boolean);
const paths = () => tree().map((l) => l.slice(7));
const show = (path: string) => git('cat-file', '-p', `${BRANCH}:${path}`);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'minions-snap-'));
  box = join(root, 'box');
  gitDir = join(root, 'data.git');
  put('internal/home/.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }));
  put('internal/home/.claude/projects/-workspace/s1.jsonl', `${JSON.stringify({ text: `token ${TOKEN} here` })}\n`);
  put('internal/home/.claude/projects/-workspace/memory/MEMORY.md', '- note\n');
  put('internal/workspace/app/src/main.ts', 'export {};\n');
  put('internal/workspace/app/.git/config', '[core]\n');
  put('internal/workspace/app/node_modules/x/index.js', 'x');
  put('internal/home/.claude/skills/synced/acct/pdf/SKILL.md', 'downloaded again');
  put('internal/home/.claude/skills/mine/SKILL.md', 'written here');
  put('internal/workspace/app/.gitignore', '*\n');
  put('internal/workspace/app/.env', `API_TOKEN=${TOKEN}\n`);
  put('external/claude/history.jsonl', '{}\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('snapshot', () => {
  it('commits the box without nested .git dirs and regenerable paths', async () => {
    const r = await snapshot({ boxDir: box, gitDir });
    expect(r.changed).toBe(true);
    expect(paths().sort()).toEqual([
      'external/claude/history.jsonl',
      'internal/home/.claude/.credentials.json',
      'internal/home/.claude/projects/-workspace/memory/MEMORY.md',
      'internal/home/.claude/projects/-workspace/s1.jsonl',
      'internal/home/.claude/skills/mine/SKILL.md',
      'internal/workspace/app/.env',
      'internal/workspace/app/.gitignore',
      'internal/workspace/app/src/main.ts',
    ]);
    expect(r.secretFiles).toBe(2);
    expect(r.leftOut).toEqual({
      '**/node_modules/**': { count: 1, paths: ['internal/workspace/app/node_modules/'] },
      'internal/home/.claude/skills/synced/**': { count: 1, paths: ['internal/home/.claude/skills/synced/'] },
      'nested .git': { count: 1, paths: ['internal/workspace/app/.git'] },
    });
  });

  it('keeps secret files as templates: keys without values', async () => {
    await snapshot({ boxDir: box, gitDir });
    expect(show('internal/workspace/app/.env')).toBe('API_TOKEN=[REDACTED]\n');
    expect(JSON.parse(show('internal/home/.claude/.credentials.json'))).toEqual({ claudeAiOauth: { accessToken: '[REDACTED]' } });
    put('internal/home/.ssh/id_ed25519', 'key');
    const r = await snapshot({ boxDir: box, gitDir });
    expect(paths()).not.toContain('internal/home/.ssh/id_ed25519');
    expect(r.leftOut['SSH and GPG keys']).toEqual({ count: 1, paths: ['internal/home/.ssh/id_ed25519'] });
  });

  it('masks the values of the secret files in every other file, at the same length', async () => {
    await snapshot({ boxDir: box, gitDir });
    const stored = show('internal/home/.claude/projects/-workspace/s1.jsonl');
    const original = readFileSync(join(box, 'internal/home/.claude/projects/-workspace/s1.jsonl'), 'utf8');
    expect(stored).not.toContain(TOKEN);
    expect(stored.length).toBe(original.length);
    expect(() => JSON.parse(stored)).not.toThrow();
  });

  it('masks known values from outside the box', async () => {
    const hostSecret = tok('host-', 'only-', 'secret-value-42');
    put('internal/tmp/log.txt', `leaked ${hostSecret}\n`);
    await snapshot({ boxDir: box, gitDir, known: [hostSecret] });
    expect(show('internal/tmp/log.txt')).not.toContain(hostSecret);
  });

  it('writes nothing new when the box is unchanged, and reads only changed files', async () => {
    const old = Date.now() - 60_000;
    const first = await snapshot({ boxDir: box, gitDir, now: () => new Date(old + 120_000) });
    const again = await snapshot({ boxDir: box, gitDir, now: () => new Date(old + 180_000) });
    expect(again).toMatchObject({ changed: false, commit: first.commit, read: 0 });
    put('internal/workspace/app/src/main.ts', 'export const x = 1;\n');
    const third = await snapshot({ boxDir: box, gitDir });
    expect(third.changed).toBe(true);
    expect(third.read).toBe(1);
    expect(git('rev-parse', `${BRANCH}~1`).trim()).toBe(first.commit);
  });

  it('records deletions, symlinks as links and the executable bit', async () => {
    await snapshot({ boxDir: box, gitDir });
    rmSync(join(box, 'external/claude/history.jsonl'));
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, `host file with ${TOKEN}`);
    symlinkSync(outside, join(box, 'internal/workspace/link'));
    put('internal/workspace/run.sh', '#!/bin/sh\n');
    chmodSync(join(box, 'internal/workspace/run.sh'), 0o755);
    await snapshot({ boxDir: box, gitDir });
    expect(paths()).not.toContain('external/claude/history.jsonl');
    expect(tree()).toContain('120000 internal/workspace/link');
    expect(show('internal/workspace/link')).toBe(outside);
    expect(tree()).toContain('100755 internal/workspace/run.sh');
  });

  it('honours the globs in data-exclude', async () => {
    put('data-exclude', '# big downloads\ninternal/workspace/downloads/**\n');
    put('internal/workspace/downloads/a.iso', 'iso');
    await snapshot({ boxDir: box, gitDir });
    expect(paths()).toContain('data-exclude');
    expect(paths()).not.toContain('internal/workspace/downloads/a.iso');
  });

  it('keeps what a line with ! names, inside what an earlier line left out; a later line still leaves out', async () => {
    put('data-exclude', ['internal/tmp/**', '!internal/tmp/claude-*/**', 'internal/tmp/**/cache/**', '!internal/workspace/app/node_modules/x/**'].join('\n'));
    put('internal/tmp/atslint-1/a.html', 'left by a test');
    put('internal/tmp/note.log', 'log');
    put('internal/tmp/claude-1000/-app/s1/scratchpad/result.md', 'worth keeping');
    put('internal/tmp/claude-1000/-app/s1/scratchpad/cache/big.bin', 'a download');
    put('internal/tmp/claude-1000/-app/s1/scratchpad/node_modules/y/index.js', 'y');
    put('internal/tmp/claude-1000/-app/s1/scratchpad/clone/.git/config', '[core]\n');
    put('internal/tmp/atslint-1/repo/.git/config', '[core]\n');
    const r = await snapshot({ boxDir: box, gitDir });
    const tmp = paths().filter((p) => p.startsWith('internal/tmp/'));
    expect(tmp).toEqual(['internal/tmp/claude-1000/-app/s1/scratchpad/result.md']);
    // What the built-in list leaves out stays out, also inside a kept folder.
    expect(paths()).not.toContain('internal/workspace/app/node_modules/x/index.js');
    expect(paths()).not.toContain('internal/tmp/claude-1000/-app/s1/scratchpad/node_modules/y/index.js');
    expect(r.leftOut['internal/tmp/**']).toMatchObject({ count: 2 });
    expect(r.leftOut['internal/tmp/**/cache/**']).toMatchObject({ count: 1 });
    // Repositories are looked for in the same places.
    expect(await findRepos(box, await readExcludes(box))).toEqual(['internal/tmp/claude-1000/-app/s1/scratchpad/clone', 'internal/workspace/app']);
  });

  it('saves a file of data-exact as it is but for the known values, and reads it again when the list changes', async () => {
    const lookalike = tok('token=', '4f3c2b1a0d9e8f7a6b5c4d3e2f1a0b9c8d7e');
    const text = `boards:\n  - api: https://careers.example.com/api/positions?${lookalike}\n  - key: ${TOKEN}\n`;
    put('internal/workspace/app/portals.yml', text);
    put('internal/workspace/app/notes/meeting.md', text);
    const first = await snapshot({ boxDir: box, gitDir });
    expect(first.exact).toBe(0);
    expect(show('internal/workspace/app/portals.yml')).not.toContain(lookalike);
    writeFileSync(join(box, 'data-exact'), '# working files\ninternal/workspace/app/portals.yml\ninternal/workspace/app/.env\n');
    const second = await snapshot({ boxDir: box, gitDir });
    expect(second).toMatchObject({ changed: true, exact: 1 });
    // The list changed, so every file was read again; the known value is masked wherever it is.
    expect(second.read).toBe(second.files);
    expect(show('internal/workspace/app/portals.yml')).toContain(lookalike);
    expect(show('internal/workspace/app/portals.yml')).not.toContain(TOKEN);
    expect(show('internal/workspace/app/notes/meeting.md')).not.toContain(lookalike);
    // A secret file stays a template, whatever the list says.
    expect(show('internal/workspace/app/.env')).not.toContain(TOKEN);
    expect((await snapshot({ boxDir: box, gitDir })).changed).toBe(false);
  });

  it('stops on a file over 95 MB and names it, writing nothing', async () => {
    put('internal/workspace/big.bin', '');
    truncateSync(join(box, 'internal/workspace/big.bin'), 96 * 1024 * 1024);
    await expect(snapshot({ boxDir: box, gitDir })).rejects.toMatchObject({ code: 'PRECONDITION', details: { files: ['internal/workspace/big.bin'] } });
    expect(() => git('rev-parse', '--verify', BRANCH)).toThrow();
  });

  it('copies a live SQLite database consistently and leaves its -wal file out', async () => {
    const dbPath = join(box, 'internal/home/state/minions.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new (loadSqlite().DatabaseSync)(dbPath);
    try {
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'kept\');');
      await snapshot({ boxDir: box, gitDir });
    } finally { db.close(); }
    expect(paths()).toContain('internal/home/state/minions.db');
    expect(paths().some((p) => p.endsWith('-wal') || p.endsWith('-shm'))).toBe(false);
    const copy = join(root, 'copy.db');
    writeFileSync(copy, execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${BRANCH}:internal/home/state/minions.db`]));
    const back = new (loadSqlite().DatabaseSync)(copy);
    try { expect(back.prepare('SELECT v FROM t').all()).toEqual([{ v: 'kept' }]); } finally { back.close(); }
  });

  it('refuses a missing box', async () => {
    await expect(snapshot({ boxDir: join(root, 'nope'), gitDir })).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});
