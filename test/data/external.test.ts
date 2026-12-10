import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeProjectDir, restoreExternal, saveExternal } from '../../src/data/external.js';

let tmp: string, box: string, env: NodeJS.ProcessEnv, project: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'minions-ext-data-'));
  box = join(tmp, 'box');
  env = { CLAUDE_CONFIG_DIR: join(tmp, 'claude') };
  project = claudeProjectDir('/work/my.app', env);
  mkdirSync(join(project, 'memory'), { recursive: true });
  writeFileSync(join(project, 'memory', 'MEMORY.md'), '- note\n');
  writeFileSync(join(project, 's1.jsonl'), '{}\n');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('the external agent\'s state', () => {
  it('lives where Claude Code names the project directory', () => {
    expect(project).toBe(join(tmp, 'claude', 'projects', '-work-my-app'));
  });

  it('is copied into the box, and only what changed the next time', async () => {
    expect(await saveExternal(box, '/work/my.app', env)).toBe(2);
    expect(readFileSync(join(box, 'external', 'claude-project', 'memory', 'MEMORY.md'), 'utf8')).toBe('- note\n');
    expect(await saveExternal(box, '/work/my.app', env)).toBe(0);
    writeFileSync(join(project, 's1.jsonl'), '{}\n{}\n');
    expect(await saveExternal(box, '/work/my.app', env)).toBe(1);
    expect(await saveExternal(box, '/work/other', env)).toBe(0);
  });

  it('comes back on a machine that has none, under that machine\'s project path', async () => {
    await saveExternal(box, '/work/my.app', env);
    const other = { CLAUDE_CONFIG_DIR: join(tmp, 'claude2') };
    expect(await restoreExternal(box, '/srv/app', other)).toBe(true);
    expect(readFileSync(join(claudeProjectDir('/srv/app', other), 's1.jsonl'), 'utf8')).toBe('{}\n');
    writeFileSync(join(claudeProjectDir('/srv/app', other), 's1.jsonl'), 'newer here\n');
    utimesSync(join(claudeProjectDir('/srv/app', other), 's1.jsonl'), new Date(), new Date());
    expect(await restoreExternal(box, '/srv/app', other)).toBe(false);
    expect(readFileSync(join(claudeProjectDir('/srv/app', other), 's1.jsonl'), 'utf8')).toBe('newer here\n');
  });
});
