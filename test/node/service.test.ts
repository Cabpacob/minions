import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner } from '../../src/core/exec.js';
import { installService, uninstallService, unitText } from '../../src/node/service.js';

let home: string;
let calls: string[][];
const runner: Runner = async (_cmd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'minions-service-')); calls = []; });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('the node service', () => {
  it('starts the node with the environment it needs, quoted for systemd', () => {
    const text = unitText({ node: '/usr/bin/node', cli: '/opt/my apps/cli.js', env: { PATH: '/usr/bin:/home/a/.local/bin', CLAUDE_CONFIG_DIR: '/home/a/.claude-x', OTHER: 'no' } });
    expect(text).toContain('ExecStart="/usr/bin/node" "/opt/my apps/cli.js" node start');
    expect(text).toContain('Environment="PATH=/usr/bin:/home/a/.local/bin"');
    expect(text).toContain('Environment="CLAUDE_CONFIG_DIR=/home/a/.claude-x"');
    expect(text).not.toContain('OTHER');
    expect(text).toContain('WantedBy=default.target');
    expect(text).toContain('KillMode=process');
  });

  it('is installed, enabled and started, and removed again', async () => {
    const r = await installService({ runner, home, env: { PATH: '/usr/bin' } });
    expect(r.unit).toBe(join(home, '.config', 'systemd', 'user', 'minions-node.service'));
    expect(readFileSync(r.unit, 'utf8')).toContain('node start');
    expect(calls).toEqual([['--user', 'daemon-reload'], ['--user', 'enable', '--now', 'minions-node.service']]);
    calls = [];
    await uninstallService({ runner, home });
    expect(existsSync(r.unit)).toBe(false);
    expect(calls[0]).toEqual(['--user', 'disable', '--now', 'minions-node.service']);
  });
});
