// The external agent's start on a real shell (docs/design/boxes.md, step 2.16): the guide reaches Claude Code as
// one argument, and the agent's own `minions` names its caller and explains a call made inside the sandbox.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { externalMinions, externalStart, projectGuide } from '../../src/box/external.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
let home: string, repo: string, bin: string;
// tmux stands aside: the command it would run in its pane is run here, with a stand-in for claude first on the PATH.
const runner: Runner = async (cmd, args) => {
  if (cmd === 'tmux' && args.includes('has-session')) return { code: 1, stdout: '', stderr: '' };
  if (cmd === 'tmux' && args.includes('new-session')) {
    const at = args.indexOf('-c');
    const pane = args.slice(at + 2);
    execFileSync(pane[0]!, pane.slice(1), { cwd: args[at + 1]!, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  }
  return { code: 0, stdout: '', stderr: '' };
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'minions-launch-'));
  process.env.MINIONS_HOME = join(home, 'data');
  repo = join(home, 'it\'s a repo');
  bin = join(home, 'bin');
  for (const d of [projectPaths(ID).dir, repo, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > '${join(home, 'argv')}'\n`, { mode: 0o755 });
  // A stand-in for the minions CLI: it says what it was called with, and by whom.
  writeFileSync(join(home, 'cli.mjs'), 'console.log(JSON.stringify({ args: process.argv.slice(2), caller: process.env.MINIONS_EXTERNAL_AGENT ?? null }));\n');
});
afterEach(() => { delete process.env.MINIONS_HOME; rmSync(home, { recursive: true, force: true }); });

describe('the external agent on a real shell', () => {
  it('gives Claude Code the settings and the whole guide, as one argument', async () => {
    await externalStart(ID, repo, { runner, cli: join(home, 'cli.mjs') });
    const dir = projectPaths(ID).dir;
    const argv = readFileSync(join(home, 'argv'), 'utf8').split('\0').slice(0, -1);
    const guide = await projectGuide(ID, repo);
    expect(argv).toEqual(['--settings', join(dir, 'external-settings.json'), '--setting-sources', 'user', '--append-system-prompt', guide.trimEnd()]);
    // Nothing of it was read as shell: the backticks, the `$(…)` and the quotes of the guide are all there.
    expect(argv[5]).toContain('`$(…)`');
    expect(argv[5]).toContain(`checkout of the project: \`${repo}\``);
    expect(argv[5]).toContain(`\`${externalMinions(ID)} agent send <name> '<message>'\``);
  });

  it('calls minions for the agent and says who calls', async () => {
    await externalStart(ID, repo, { runner, cli: join(home, 'cli.mjs') });
    const out = execFileSync(externalMinions(ID), ['agent', 'send', 'agent-1', 'two words; $(not run) `nor this`'], { encoding: 'utf8', env: { ...process.env, MINIONS_EXTERNAL_AGENT: '' } });
    expect(JSON.parse(out)).toEqual({ args: ['agent', 'send', 'agent-1', 'two words; $(not run) `nor this`'], caller: '1' });
  });

  it('says how to type a call that ran inside the sandbox, where the data root is hidden', async () => {
    await externalStart(ID, repo, { runner, cli: join(home, 'cli.mjs') });
    const settings = join(projectPaths(ID).dir, 'external-settings.json');
    renameSync(settings, `${settings}.hidden`);
    const r = spawnSync(externalMinions(ID), ['box', 'status'], { encoding: 'utf8' });
    expect(r.status).toBe(126);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(`minions: this call ran inside your sandbox, where minions cannot work. Type the command alone and starting with this path: nothing before it (no \`cd ... &&\`), no pipe, \`;\` or \`&&\` after it, and no backtick or $(...) anywhere in it, not even inside quotes. \`${externalMinions(ID)} agent guide\` lists the commands that leave the sandbox.\n`);
  });
});
