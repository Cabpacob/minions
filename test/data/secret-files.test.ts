import { describe, expect, it } from 'vitest';
import { harvest, secretKind } from '../../src/data/secret-files.js';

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
