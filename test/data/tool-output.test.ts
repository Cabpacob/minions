import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { maskOutputHook, maskResponse } from '../../src/data/tool-output.js';

const tok = (...parts: string[]) => parts.join('');
const SECRET = tok('fake-', 'secret-', 'value-123456');
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'minions-tool-output-'));
  mkdirSync(join(tmp, 'home', '.claude'), { recursive: true });
  mkdirSync(join(tmp, 'repo'));
  writeFileSync(join(tmp, 'repo', '.env'), `API_TOKEN=${SECRET}\n`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('maskResponse', () => {
  it('masks strings anywhere in the response and keeps its shape', () => {
    const response = { stdout: `API_TOKEN=${SECRET}\n`, stderr: '', interrupted: false, lines: [`again ${SECRET}`], n: 3 };
    const r = maskResponse(response, [SECRET]);
    expect(r.masked).toBeGreaterThan(0);
    expect(JSON.stringify(r.response)).not.toContain(SECRET);
    expect(Object.keys(r.response as object)).toEqual(Object.keys(response));
    expect((r.response as typeof response).interrupted).toBe(false);
    expect((r.response as typeof response).n).toBe(3);
  });

  it('finds token shapes without knowing the value', () => {
    const token = tok('gh', 'p_', 'A1b2C3d4'.repeat(5));
    expect(JSON.stringify(maskResponse({ stdout: `export GH=${token}` }, []).response)).not.toContain(token);
  });
});

describe('maskOutputHook', () => {
  const env = () => ({ HOME: join(tmp, 'home') });

  it('answers with the masked output when the tool printed a value of a nearby secret file', async () => {
    const out = await maskOutputHook(JSON.stringify({ tool_name: 'Bash', cwd: join(tmp, 'repo'), tool_response: { stdout: `the value is ${SECRET}`, stderr: '' } }), env());
    const parsed = JSON.parse(out!);
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(parsed.hookSpecificOutput.updatedToolOutput.stdout).not.toContain(SECRET);
    expect(parsed.hookSpecificOutput.updatedToolOutput.stderr).toBe('');
  });

  it('knows the Claude login also when the image moved Claude Code\'s folder', async () => {
    const login = tok('fake-', 'login-', 'token-987654');
    mkdirSync(join(tmp, 'moved'));
    writeFileSync(join(tmp, 'moved', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: login } }));
    const input = JSON.stringify({ cwd: join(tmp, 'repo'), tool_response: { stdout: `it is ${login}`, stderr: '' } });
    expect(await maskOutputHook(input, env())).toBeNull();
    expect(JSON.parse((await maskOutputHook(input, { ...env(), CLAUDE_CONFIG_DIR: join(tmp, 'moved') }))!).hookSpecificOutput.updatedToolOutput.stdout).not.toContain(login);
  });

  it('says nothing when there is nothing to mask', async () => {
    expect(await maskOutputHook(JSON.stringify({ cwd: join(tmp, 'repo'), tool_response: { stdout: 'hello', stderr: '' } }), env())).toBeNull();
    expect(await maskOutputHook(JSON.stringify({ cwd: join(tmp, 'repo') }), env())).toBeNull();
  });
});
