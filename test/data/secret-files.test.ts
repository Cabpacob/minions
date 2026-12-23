import { describe, expect, it } from 'vitest';
import { harvest, lasting, secretKind, template } from '../../src/data/secret-files.js';

const tok = (...parts: string[]) => parts.join('');

describe('secretKind', () => {
  it('names the secret files of a box', () => {
    expect(secretKind('internal/home/.claude/.credentials.json')).toBe('structured');
    expect(secretKind('external/claude/.credentials.json')).toBe('structured');
    expect(secretKind('internal/home/.claude.json')).toBe('structured');
    expect(secretKind('internal/workspace/app/.env')).toBe('structured');
    expect(secretKind('internal/workspace/app/.env.production')).toBe('structured');
    expect(secretKind('internal/home/.config/gh/hosts.yml')).toBe('structured');
    expect(secretKind('internal/home/.local/share/minions/credentials/3f2b/telegram-bot-token')).toBe('whole');
    expect(secretKind('internal/home/.local/share/minions/projects/3f2b/secrets/env/API_KEY')).toBe('whole');
    expect(secretKind('internal/home/.ssh/id_ed25519')).toBe('unread');
  });

  it('leaves ordinary files and env templates alone', () => {
    for (const p of ['internal/workspace/app/.env.example', 'internal/workspace/app/src/env.ts', 'internal/home/.claude/settings.json',
      'internal/workspace/app/credentials.md']) {
      expect(secretKind(p), p).toBeNull();
    }
  });
});

describe('harvest', () => {
  it('reads the token fields of a JSON credentials file', () => {
    const access = tok('sk-ant-', 'oat01-', 'AbcDef123456');
    const refresh = tok('sk-ant-', 'ort01-', 'GhiJkl789012');
    const text = JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt: 1, subscriptionType: 'max' } });
    expect(harvest(text, 'structured').sort()).toEqual([access, refresh].sort());
  });

  it('reads secret-named keys of env and yaml files only', () => {
    const text = ['export GITHUB_TOKEN="ghtoken-value-123"', 'PORT=3000', 'DATABASE_HOST=localhost.example',
      'API_HASH=abcdef0123456789', '  oauth_token: gho-value-456789', 'EMPTY_SECRET=${FROM_ENV}'].join('\n');
    expect(harvest(text, 'structured').sort()).toEqual(['abcdef0123456789', 'gho-value-456789', 'ghtoken-value-123']);
  });

  it('reads passwords of credential URLs and netrc lines', () => {
    const text = 'https://ada:url-pass-123@github.com\nmachine example.com login ada password netrc-pass-456';
    expect(harvest(text, 'structured').sort()).toEqual(['netrc-pass-456', 'url-pass-123']);
  });

  it('takes a whole-value file as it is', () => {
    expect(harvest('  token-in-a-file-789\n', 'whole')).toEqual(['token-in-a-file-789']);
  });
});

describe('lasting', () => {
  const access = tok('sk-ant-', 'oat01-', 'AbcDef123456');
  const refresh = tok('sk-ant-', 'ort01-', 'GhiJkl789012');
  const server = { accessToken: 'mcp-access-345678', refreshToken: 'mcp-refresh-901234', clientSecret: 'registered-once-5678' };
  const file = 'internal/home/.claude/.credentials.json';
  const text = (own: object, more: object = {}) => JSON.stringify({ claudeAiOauth: { expiresAt: 1, scopes: ['user:inference'], ...own }, ...more });

  it('takes the two tokens of the login itself out of a login file, and nothing else', () => {
    const whole = text({ accessToken: access, refreshToken: refresh }, { mcpOAuth: { 'tracker|1a2b': server } });
    expect(JSON.parse(lasting(whole, file))).toEqual({ claudeAiOauth: { expiresAt: 1, scopes: ['user:inference'] }, mcpOAuth: { 'tracker|1a2b': server } });
    expect(harvest(lasting(whole, file), 'structured').sort()).toEqual([server.accessToken, server.refreshToken, server.clientSecret].sort());
  });

  it('keeps another key of the login, the same token in another place, and what is under the key but is no string', () => {
    const whole = text({ accessToken: access, idToken: 'identity-token-2468', refreshToken: { token: 'nested-token-13579' } }, { mcpOAuth: { tracker: { accessToken: access } } });
    expect(harvest(lasting(whole, file), 'structured').sort()).toEqual([access, 'identity-token-2468', 'nested-token-13579'].sort());
  });

  it('leaves every other file as it is, whatever its keys are called, and a login file that is cut short', () => {
    const whole = text({ accessToken: access, refreshToken: refresh });
    const flat = JSON.stringify({ accessToken: access });
    expect(lasting(whole, 'internal/home/.claude.json')).toBe(whole);
    expect(lasting(`accessToken=${access}\n`, 'internal/workspace/app/.env')).toBe(`accessToken=${access}\n`);
    expect(lasting(whole.slice(0, 40), file)).toBe(whole.slice(0, 40));
    expect(lasting(flat, file)).toBe(flat);
  });
});

describe('template', () => {
  it('keeps the shape of a JSON file and hides token fields and MCP env values', () => {
    const text = JSON.stringify({ claudeAiOauth: { accessToken: 'secret-access-1', expiresAt: 5, scopes: ['user:inference'] }, theme: 'dark',
      mcpServers: { db: { command: 'npx', env: { DB_URL: 'postgres://example' }, headers: { 'X-Any': 'value' } } } });
    expect(JSON.parse(template(text, 'structured', 'internal/home/.claude.json'))).toEqual({
      claudeAiOauth: { accessToken: '[REDACTED]', expiresAt: 5, scopes: ['user:inference'] }, theme: 'dark',
      mcpServers: { db: { command: 'npx', env: { DB_URL: '[REDACTED]' }, headers: { 'X-Any': '[REDACTED]' } } },
    });
  });

  it('does not take a point in time for a secret, whatever its key is called', () => {
    const text = JSON.stringify({ claudeCodeFirstTokenDate: '2026-11-27T15:32:10.123Z', refreshToken: 'secret-refresh-2' });
    expect(JSON.parse(template(text, 'structured', 'internal/home/.claude.json'))).toEqual({ claudeCodeFirstTokenDate: '2026-11-27T15:32:10.123Z', refreshToken: '[REDACTED]' });
    expect(harvest(text, 'structured')).toEqual(['secret-refresh-2']);
  });

  it('hides every value of an env file, commented lines included, and keeps the keys', () => {
    const text = '# settings\nPORT=3000\nexport API_TOKEN="abc"\n# OLD_KEY=xyz\n';
    expect(template(text, 'structured', 'internal/workspace/app/.env')).toBe('# settings\nPORT=[REDACTED]\nexport API_TOKEN=[REDACTED]\n# OLD_KEY=[REDACTED]\n');
  });

  it('hides only the secret-named values of other line files', () => {
    const text = 'github.com:\n  user: ada\n  oauth_token: gho-value\nhttps://ada:pw@github.com\nmachine x login ada password p';
    expect(template(text, 'structured', 'internal/home/.config/gh/hosts.yml'))
      .toBe('github.com:\n  user: ada\n  oauth_token: [REDACTED]\nhttps://ada:[REDACTED]@github.com\nmachine x login ada password [REDACTED]');
  });

  it('replaces a whole-value file', () => {
    expect(template('token-in-a-file-789\n', 'whole', 'x')).toBe('[REDACTED]\n');
  });
});
