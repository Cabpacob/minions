import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectPaths } from '../../src/core/paths.js';
import { saveRegistry } from '../../src/host/registry.js';
import { syncDue } from '../../src/node/sync-loop.js';

const A = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const B = '4a3c9d2f-8e5b-4f0c-8d3a-2b3c4d5e6f70';
const NOW = Date.parse('2026-12-10T12:00:00Z');
let home: string;
let synced: { id: string; inBox: boolean; repoPath?: string }[];
let up: Set<string>;
const run = () => syncDue({
  now: () => NOW, running: async (id) => up.has(id),
  sync: async (id, o) => { synced.push({ id, inBox: !!o?.inBox, ...(o?.repoPath ? { repoPath: o.repoPath } : {}) }); return { at: '' }; },
});
const last = (id: string, minutesAgo: number) => writeFileSync(join(projectPaths(id).dir, 'minions-sync.json'), JSON.stringify({ at: new Date(NOW - minutesAgo * 60_000).toISOString() }));
const request = (id: string) => { const d = join(projectPaths(id).boxDir, 'internal', 'tmp'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'minions-sync-request'), ''); return join(d, 'minions-sync-request'); };

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'minions-loop-'));
  process.env.MINIONS_HOME = home;
  synced = [];
  up = new Set();
  await saveRegistry({ version: 1, projects: { [A]: { gitCommonDir: '/a/.git', repoPath: '/a', visibility: 'private' }, [B]: { gitCommonDir: '/b/.git', repoPath: '/b', visibility: 'private' } } });
  mkdirSync(projectPaths(A).dataGitDir, { recursive: true });
  mkdirSync(projectPaths(B).dir, { recursive: true });
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('syncDue', () => {
  it('syncs a project with a data repository that was never synced, and skips one without', async () => {
    expect(await run()).toEqual([A]);
    expect(synced).toEqual([{ id: A, inBox: false, repoPath: '/a' }]);
  });

  it('waits 30 minutes between syncs when nothing asks', async () => {
    last(A, 29);
    expect(await run()).toEqual([]);
    last(A, 31);
    up.add(A);
    expect(await run()).toEqual([A]);
    expect(synced.at(-1)).toMatchObject({ inBox: true });
  });

  it('syncs sooner after an agent\'s turn, but not within 5 minutes of the last one', async () => {
    const file = request(A);
    last(A, 3);
    expect(await run()).toEqual([]);
    expect(existsSync(file)).toBe(true);
    last(A, 6);
    expect(await run()).toEqual([A]);
    expect(existsSync(file)).toBe(false);
  });
});
