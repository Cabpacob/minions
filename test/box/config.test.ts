import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configStamp, parseBoxConfig, readBoxConfig, stampedRepo } from '../../src/box/config.js';

let repo: string;
beforeEach(() => { repo = mkdtempSync(join(tmpdir(), 'minions-box-config-')); mkdirSync(join(repo, '.minions')); });
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('box config', () => {
  it('is empty for a project without the file', async () => {
    expect(await readBoxConfig(repo)).toEqual({});
    expect(configStamp({})).toBe('');
  });

  it('reads the limits, the ports and the path of the clone', async () => {
    writeFileSync(join(repo, '.minions', 'box.json'), '{ "shm": "1g", "ports": [8080, 3000], "repo": "/app", "cpus": 8, "memory": "12g" }');
    const c = await readBoxConfig(repo);
    expect(c).toEqual({ repo: '/app', ports: [3000, 8080], memory: '12g', cpus: 8, shm: '1g' });
    // The same settings give the same stamp, however the file orders them.
    expect(configStamp(c)).toBe(configStamp(parseBoxConfig('{"memory":"12g","cpus":8,"repo":"/app","shm":"1g","ports":[3000,8080]}')));
    expect(stampedRepo(configStamp(c))).toBe('/app');
    expect(stampedRepo('')).toBeUndefined();
  });

  it('refuses what could widen the box or is not understood', () => {
    const bad = ['[]', 'no json', '{"mounts":["/"]}', '{"repo":"app"}', '{"repo":"/"}', '{"repo":"/etc/x"}', '{"repo":"/home/agent"}', '{"repo":"/workspace/repo"}',
      '{"repo":"/a/../etc"}', '{"repo":"/a b"}', '{"repo":"/app/"}', '{"ports":[80]}', '{"ports":[8080,8080]}', '{"ports":["8080"]}', '{"ports":"8080"}',
      '{"ports":["0.0.0.0:8080"]}', '{"memory":"lots"}', '{"memory":12}', '{"shm":"1 g"}', '{"cpus":0}', '{"cpus":"4"}'];
    for (const text of bad) expect(() => parseBoxConfig(text), text).toThrowError(expect.objectContaining({ code: 'PRECONDITION' }));
    expect(parseBoxConfig('{"repo":"/srv2/my.project_1","ports":[]}')).toEqual({ repo: '/srv2/my.project_1' });
  });
});
