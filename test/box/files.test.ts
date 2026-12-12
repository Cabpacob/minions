import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner, RunOptions, RunResult } from '../../src/core/exec.js';
import { saveUpload, uploadName } from '../../src/box/files.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const NOW = new Date('2026-12-12T04:05:06.789Z');
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
let dir: string, calls: { args: string[]; opts?: RunOptions }[], running: boolean;
const runner: Runner = async (_cmd, args, opts) => {
  calls.push({ args, opts });
  if (args[0] === 'container') return running ? ok('true img \n') : { code: 1, stdout: '', stderr: '' };
  return ok();
};

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'minions-files-')); calls = []; running = true; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('files for an agent', () => {
  it('names a file by the time it came and a plain form of its own name, its extension kept', () => {
    expect(uploadName('Screenshot from 2026-12-12 04-00-00.png', NOW)).toBe('20261212040506-Screenshot-from-2026-12-12-04-00-00.png');
    expect(uploadName('../../etc/passwd', NOW)).toBe('20261212040506-etc-passwd');
    expect(uploadName('Налоги 2025.pdf', NOW)).toBe('20261212040506-Налоги-2025.pdf');
    expect(uploadName('', NOW)).toBe('20261212040506-file');
    expect(uploadName(`${'x'.repeat(200)}.png`, NOW)).toMatch(/^20261212040506-x{76}\.png$/);
  });

  it('writes a file of an internal agent inside its box, by a process of the container', async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]);
    expect(await saveUpload(ID, dir, 'agent-1', 'shot.png', data, { runner, now: NOW })).toEqual({ path: '/workspace/uploads/20261212040506-shot.png', bytes: 6 });
    const exec = calls.find((c) => c.args[0] === 'exec')!;
    expect(exec.args).toEqual(['exec', '-i', 'minions-box-3f2b8c1e', 'sh', '-c', 'mkdir -p "$1" && set -C && base64 -d > "$1/$2"', 'sh', '/workspace/uploads', '20261212040506-shot.png']);
    expect(Buffer.from(String(exec.opts?.input), 'base64')).toEqual(data);
    running = false;
    await expect(saveUpload(ID, dir, 'agent-1', 'shot.png', data, { runner, now: NOW })).rejects.toThrow('The box is not running.');
  });

  it('keeps a file of the external agent in the project\'s .git folder, never over a link or another file', async () => {
    mkdirSync(join(dir, '.git'));
    const r = await saveUpload(ID, dir, 'external', 'notes.txt', Buffer.from('hello'), { runner, now: NOW });
    expect(r.path).toBe(join(dir, '.git', 'minions-uploads', '20261212040506-notes.txt'));
    expect(readFileSync(r.path, 'utf8')).toBe('hello');
    await expect(saveUpload(ID, dir, 'external', 'notes.txt', Buffer.from('again'), { runner, now: NOW })).rejects.toThrow();
    expect(calls).toEqual([]);
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere);
    rmSync(join(dir, '.git', 'minions-uploads'), { recursive: true });
    symlinkSync(elsewhere, join(dir, '.git', 'minions-uploads'));
    await expect(saveUpload(ID, dir, 'external', 'b.txt', Buffer.from('x'), { runner, now: NOW })).rejects.toThrow('refusing');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses an empty file, one that is too large, and a project folder without .git', async () => {
    await expect(saveUpload(ID, dir, 'agent-1', 'a', Buffer.alloc(0), { runner })).rejects.toThrow('empty');
    await expect(saveUpload(ID, dir, 'agent-1', 'a', Buffer.alloc(25 * 1024 * 1024 + 1), { runner })).rejects.toThrow('larger than 25 MB');
    await expect(saveUpload(ID, dir, 'external', 'a', Buffer.from('x'), { runner })).rejects.toThrow('no .git folder');
    expect(existsSync(join(dir, '.git'))).toBe(false);
  });
});
