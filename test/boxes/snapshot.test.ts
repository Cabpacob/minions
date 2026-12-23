import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSqlite } from '../../src/runtime/db.js';
import { findRepos } from '../../src/data/repos.js';
import { BRANCH, holds, readExcludes, snapshot } from '../../src/data/snapshot.js';

const tok = (...parts: string[]) => parts.join('');
const TOKEN = tok('sk-ant-', 'oat01-', 'Zq8Wx7Ev6Rc5Tb4Yn3Um2Il1Ok0Pj9');
const NEXT = tok('sk-ant-', 'oat01-', 'Kd7Lm2Np9Qr4St6Uv1Wx8Yz3Ab5Cd0');
const LOGIN = 'internal/home/.claude/.credentials.json';
const ENV = 'internal/workspace/app/.env';
const login = (own: object, more: object = {}) => JSON.stringify({ claudeAiOauth: { ...own, expiresAt: 1 }, ...more });
// No pattern knows a token in base64: only its value does.
const b64 = (s: string) => Buffer.from(s).toString('base64');
const masked = (s: string) => `[REDACTED${'*'.repeat(s.length - 10)}]`;

let root: string, box: string, gitDir: string, clock = 0;
const put = (rel: string, data: string | Buffer) => { mkdirSync(dirname(join(box, rel)), { recursive: true }); writeFileSync(join(box, rel), data); };
const git = (...args: string[]) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tree = () => git('ls-tree', '-r', '--format=%(objectmode) %(path)', BRANCH).trim().split('\n').filter(Boolean);
const paths = () => tree().map((l) => l.slice(7));
const show = (path: string) => git('cat-file', '-p', `${BRANCH}:${path}`);
// One save after another, a minute apart, each later than all that was written before it.
const save = (known?: string[]) => {
  clock = Math.max(clock, Date.now()) + 60_000;
  const at = clock;
  return snapshot({ boxDir: box, gitDir, ...(known ? { known } : {}), now: () => new Date(at) });
};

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

  it('goes on after a save that was cut off between writing its commit and moving the branch', async () => {
    await save();
    const who = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const left = execFileSync('git', ['--git-dir', gitDir, 'commit-tree', git('rev-parse', `${BRANCH}^{tree}`).trim(), '-m', 'left behind'], { encoding: 'utf8', env: { ...process.env, ...who } }).trim();
    git('update-ref', 'refs/minions/pending', left);
    put('internal/tmp/new.txt', 'new\n');
    expect(await save()).toMatchObject({ changed: true, read: 1 });
    expect(git('for-each-ref', 'refs/minions')).toBe('');
  });

  it('reads a file again that was younger than two seconds when the save before started', async () => {
    const ahead = 'internal/tmp/ahead.log', young = 'internal/tmp/run.log', touched = 'internal/tmp/touched.log';
    put(ahead, 'written a while ago, with a time that is still to come\n');
    utimesSync(join(box, ahead), new Date(Date.now() + 3600_000), new Date(Date.now() + 3600_000));
    await new Promise((done) => setTimeout(done, 80));
    put(young, 'still being written\n');
    put(touched, 'written just now, with the time of an old file\n');
    utimesSync(join(box, touched), new Date(0), new Date(0));
    // This save starts less than two seconds after the last two writes, and more than that after all others.
    const start = statSync(join(box, young)).ctimeMs + 1960;
    await snapshot({ boxDir: box, gitDir, now: () => new Date(start) });
    // Nothing changed since, but a write within the same moment could have left more than what was stored.
    expect(await snapshot({ boxDir: box, gitDir, now: () => new Date(start + 60_000) })).toMatchObject({ changed: false, read: 3 });
  });

  it('searches the kept files for the new tokens when Claude Code renews its login, and reads only what changed', async () => {
    const refresh = tok('sk-ant-', 'ort01-', 'Ef2Gh7Ij4Kl9Mn1Op6Qr3St8Uv5Wx0');
    const refreshed = tok('sk-ant-', 'ort01-', 'Yz1Ab6Cd3Ef8Gh5Ij0Kl7Mn2Op9Qr4');
    // Only the login file holds the tokens.
    put(ENV, 'PORT=3000\n');
    put(LOGIN, login({ accessToken: TOKEN, refreshToken: refresh }));
    put('internal/tmp/first.log', `kept ${b64(refresh)}\n`);
    expect((await save()).searched).toBe(false);
    put(LOGIN, login({ accessToken: NEXT, refreshToken: refreshed }));
    put('internal/tmp/renewal.log', `sent ${NEXT}\nkept ${b64(refreshed)}\n`);
    // The login file and the new log are read; the eight files that did not change keep what was stored of them.
    expect(await save()).toMatchObject({ changed: true, files: 10, read: 2, searched: true });
    expect(show('internal/tmp/renewal.log')).toBe(`sent ${masked(NEXT)}\nkept ${masked(b64(refreshed))}\n`);
    // So a token that is gone stays masked where it was.
    expect(show('internal/tmp/first.log')).toBe(`kept ${masked(b64(refresh))}\n`);
    // What is kept now is known to hold none of these tokens: the next save does not search again.
    expect(await save()).toMatchObject({ read: 0, searched: false });
  });

  it('reads every file again when another secret file gets a new value, and masks it where it lay before', async () => {
    const note = 'internal/workspace/app/notes/setup.md';
    const pasted = tok('pasted-', 'by-hand-', '4815162342');
    put(note, `Call the service with ${pasted} for now.\n`);
    await save();
    expect(show(note)).toContain(pasted);
    put(ENV, `API_TOKEN=${TOKEN}\nSERVICE_TOKEN=${pasted}\n`);
    const second = await save();
    expect(second.read).toBe(second.files);
    expect(show(note)).not.toContain(pasted);
  });

  it('reads every file again when a renewed token is also the value of another secret file', async () => {
    const note = 'internal/workspace/app/notes/setup.md';
    put(ENV, 'PORT=3000\n');
    put(note, `kept ${b64(NEXT)}\n`);
    await save();
    expect(show(note)).toContain(b64(NEXT));
    // The token is no longer one that only a login renews: someone wrote it into .env as well.
    put(LOGIN, login({ accessToken: NEXT }));
    put(ENV, `PORT=3000\nCLAUDE_CODE_OAUTH_TOKEN=${NEXT}\n`);
    const second = await save();
    expect(second).toMatchObject({ read: second.files, searched: false });
    expect(show(note)).not.toContain(b64(NEXT));
  });

  it('reads every file again when the caller brings a renewed token too', async () => {
    const note = 'internal/workspace/app/notes/setup.md';
    put(ENV, 'PORT=3000\n');
    put(note, `kept ${b64(NEXT)}\n`);
    await save([]);
    put(LOGIN, login({ accessToken: NEXT }));
    const second = await save([NEXT]);
    expect(second).toMatchObject({ read: second.files, searched: false });
    expect(show(note)).not.toContain(b64(NEXT));
  });

  it('reads every file again when the login file gets a new token of another server', async () => {
    const note = 'internal/workspace/app/notes/setup.md';
    const first = tok('mcp-', 'access-', '0001-Qw3Er5Ty7'), next = tok('mcp-', 'access-', '0002-Ui9Op1As3');
    put(LOGIN, login({ accessToken: TOKEN }, { mcpOAuth: { tracker: { accessToken: first } } }));
    put(note, `kept ${b64(next)}\n`);
    await save();
    // Only the tokens of Claude Code's own login are kept apart from the values that last.
    put(LOGIN, login({ accessToken: TOKEN }, { mcpOAuth: { tracker: { accessToken: next } } }));
    const second = await save();
    expect(second).toMatchObject({ read: second.files, searched: false });
    expect(show(note)).not.toContain(b64(next));
  });

  it('reads every file again when a kept file holds the token of a login file that turns up', async () => {
    const note = 'internal/workspace/app/notes/setup.md', exact = 'internal/workspace/app/notes/exact.md';
    rmSync(join(box, LOGIN));
    put(ENV, 'PORT=3000\n');
    put('data-exact', `${exact}\n`);
    put(note, `kept ${b64(TOKEN)}\n`);
    // No pattern runs over an exact file, so the token stays in it as it is until its value is known.
    put(exact, `as it was typed: ${TOKEN}\n`);
    await save();
    expect(show(note)).toContain(b64(TOKEN));
    expect(show(exact)).toContain(TOKEN);
    put(LOGIN, login({ accessToken: TOKEN }));
    const second = await save();
    expect(second).toMatchObject({ read: second.files, searched: true });
    expect(show(note)).not.toContain(b64(TOKEN));
    expect(show(exact)).not.toContain(TOKEN);
  });

  it('finds the token in a kept file that is no text', async () => {
    const dump = 'internal/workspace/app/notes/dump.bin';
    rmSync(join(box, LOGIN));
    put(ENV, 'PORT=3000\n');
    put(dump, Buffer.concat([Buffer.from([0, 255, 0, 10, 0, 200]), Buffer.from(`kept ${b64(TOKEN)}`), Buffer.from([0, 1, 2])]));
    await save();
    expect(show(dump)).toContain(b64(TOKEN));
    put(LOGIN, login({ accessToken: TOKEN }));
    const second = await save();
    expect(second.read).toBe(second.files);
    expect(show(dump)).not.toContain(b64(TOKEN));
  });

  it('reads every link again when the login tokens are new: the search does not look into what a link points to', async () => {
    const link = 'internal/workspace/app/notes/latest';
    rmSync(join(box, LOGIN));
    put(ENV, 'PORT=3000\n');
    put('internal/workspace/app/notes/setup.md', 'nothing to mask\n');
    symlinkSync(`runs/${b64(TOKEN)}.log`, join(box, link));
    const first = await save();
    expect(show(link)).toBe(`runs/${b64(TOKEN)}.log`);
    put(LOGIN, login({ accessToken: TOKEN }));
    // The login file and the link are read, and no other file: none of them holds the token.
    expect(await save()).toMatchObject({ files: first.files + 1, read: 2, searched: true });
    expect(show(link)).toBe(`runs/${masked(b64(TOKEN))}.log`);
    expect(await save()).toMatchObject({ read: 0, searched: false });
  });

  it('reads only the login file that turns up when no kept file holds its token', async () => {
    rmSync(join(box, LOGIN));
    put(ENV, 'PORT=3000\n');
    await save();
    put(LOGIN, login({ accessToken: NEXT }));
    expect(await save()).toMatchObject({ read: 1, searched: true });
  });

  it('reads every file again after a save that found the login file cut short, when a file kept from it holds the token', async () => {
    const earlier = 'internal/tmp/earlier.log', later = 'internal/tmp/later.log';
    put(ENV, 'PORT=3000\n');
    put(earlier, `kept ${b64(TOKEN)}\n`);
    await save();
    expect(show(earlier)).toBe(`kept ${masked(b64(TOKEN))}\n`);
    // A save that finds the login file cut short knows no token. What it stored before stays masked, but what it
    // reads now it cannot mask.
    put(LOGIN, login({ accessToken: TOKEN }).slice(0, 40));
    put(later, `kept ${b64(TOKEN)}\n`);
    expect(await save()).toMatchObject({ read: 2, searched: false });
    expect(show(earlier)).toBe(`kept ${masked(b64(TOKEN))}\n`);
    expect(show(later)).toContain(b64(TOKEN));
    // The next save, with the file whole again, finds that and makes up for it.
    put(LOGIN, login({ accessToken: TOKEN }));
    const third = await save();
    expect(third).toMatchObject({ read: third.files, searched: true });
    expect(show(later)).toBe(`kept ${masked(b64(TOKEN))}\n`);
  });

  it('reads every file again when an older login file is put back and a kept file holds its token', async () => {
    const between = 'internal/tmp/between.log';
    put(ENV, 'PORT=3000\n');
    await save();
    put(LOGIN, login({ accessToken: NEXT }));
    // The first token is not known any more when this file is first saved.
    put(between, `kept ${b64(TOKEN)}\n`);
    expect((await save()).read).toBe(2);
    expect(show(between)).toContain(b64(TOKEN));
    put(LOGIN, login({ accessToken: TOKEN }));
    const third = await save();
    expect(third).toMatchObject({ read: third.files, searched: true });
    expect(show(between)).not.toContain(b64(TOKEN));
    // What that second reading stored holds for the saves after it.
    expect(await save()).toMatchObject({ read: 0, searched: false });
  });

  it('searches what an older build kept: its cache does not say which login tokens it knew', async () => {
    const cache = join(gitDir, 'minions-snapshot.json');
    put(ENV, 'PORT=3000\n');
    await save();
    const { tokens, ...older } = JSON.parse(readFileSync(cache, 'utf8')) as { tokens: string };
    expect(tokens).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(cache, JSON.stringify(older));
    expect(await save()).toMatchObject({ read: 0, searched: true });
    expect(await save()).toMatchObject({ read: 0, searched: false });
    // Where there is no login token to look for, nothing is searched.
    rmSync(join(box, LOGIN));
    await save();
    writeFileSync(cache, JSON.stringify({ ...JSON.parse(readFileSync(cache, 'utf8')), tokens: undefined }));
    expect(await save()).toMatchObject({ read: 0, searched: false });
  });

  it('takes every answer of the search but a plain no for a find', async () => {
    put('internal/tmp/kept.log', 'a line that stays\n');
    await save();
    const tip = git('rev-parse', BRANCH).trim();
    expect(await holds(gitDir, tip, ['no-file-holds-this-1234'])).toBe(false);
    expect(await holds(gitDir, tip, ['no-file-holds-this-1234', 'a line that stays'])).toBe(true);
    expect(await holds(gitDir, 'no-such-commit', ['no-file-holds-this-1234'])).toBe(true);
    // git names a stored file that it cannot read, and still ends like a search that found nothing.
    const who = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const tree = execFileSync('git', ['--git-dir', gitDir, 'mktree', '--missing'], { input: `100644 blob ${'1'.repeat(40)}\tgone.log\n`, encoding: 'utf8' }).trim();
    const lost = execFileSync('git', ['--git-dir', gitDir, 'commit-tree', tree, '-m', 'a file that is not there'], { encoding: 'utf8', env: { ...process.env, ...who } }).trim();
    expect(await holds(gitDir, lost, ['no-file-holds-this-1234'])).toBe(true);
  });

  it('reads every file again when a token cannot be searched for', async () => {
    put(ENV, 'PORT=3000\n');
    await save();
    put(LOGIN, login({ accessToken: 'tökén-on-twö-lines\nor-not-in-ascii-1234' }));
    const second = await save();
    expect(second).toMatchObject({ read: second.files, searched: true });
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
