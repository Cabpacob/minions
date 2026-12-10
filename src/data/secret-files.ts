// Secret files of a box: a data snapshot keeps their keys and structure without any value, and the values in them
// are masked wherever else they occur (docs/design/boxes.md, "Data repository").
import { matchesAny } from '../config/capabilities.js';
import { MIN_MASK_BYTES } from '../core/redact.js';
import { isPlaceholder } from './mask.js';

// Each file holds one value.
const WHOLE = ['**/.local/share/minions/credentials/**', '**/.local/share/minions/projects/*/secrets/**'];
const STRUCTURED = ['**/.credentials.json', '**/.claude.json', '**/.env', '**/.env.*', '**/.git-credentials', '**/.netrc',
  '**/.config/gh/hosts.yml', '**/.docker/config.json'];
// Left out without reading: a key is masked by pattern wherever a copy turns up.
const UNREAD = ['**/.ssh/**', '**/.gnupg/**'];
const TEMPLATE = /\.env\.(?:example|sample|template|dist)$/;

export type SecretKind = 'whole' | 'structured' | 'unread';

export function secretKind(path: string): SecretKind | null {
  if (matchesAny(path, UNREAD)) return 'unread';
  if (matchesAny(path, WHOLE)) return 'whole';
  if (matchesAny(path, STRUCTURED) && !TEMPLATE.test(path)) return 'structured';
  return null;
}

const JSON_KEY = /token|secret|passw|api[_-]?key|private[_-]?key|access[_-]?key|credential|^auth$/i;
const LINE_KEY = /token|secret|passw|pwd|api_?key|private_?key|access_?key|credential|session|auth|cookie|hash/i;
// A key may only sound like a secret (`firstTokenDate`): a point in time is none.
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function harvest(text: string, kind: Exclude<SecretKind, 'unread'>): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    const t = v.trim().replace(/^(["'])(.*)\1$/, '$2');
    if (Buffer.byteLength(t, 'utf8') >= MIN_MASK_BYTES && !isPlaceholder(t)) out.add(t);
  };
  if (kind === 'whole') {
    add(text);
    text.split('\n').forEach(add);
    return [...out];
  }
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { doc = undefined; }
  if (doc !== undefined) {
    const walk = (v: unknown, key: string): void => {
      if (typeof v === 'string') { if (JSON_KEY.test(key) && !TIME.test(v)) add(v); return; }
      if (Array.isArray(v)) { v.forEach((x) => walk(x, key)); return; }
      if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
    };
    walk(doc, '');
    return [...out];
  }
  for (const line of text.split('\n')) {
    const kv = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/.exec(line);
    if (kv && LINE_KEY.test(kv[1]!)) add(kv[2]);
    for (const m of line.matchAll(/:\/\/[^\s/:@]+:([^\s/@]+)@/g)) add(m[1]);
    add(/\bpassword\s+(\S+)/.exec(line)?.[1]);
  }
  return [...out];
}

const MARK = '[REDACTED]';
const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]*)?$/;

export function template(text: string, kind: Exclude<SecretKind, 'unread'>, path: string): string {
  if (kind === 'whole') return `${MARK}\n`;
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { doc = undefined; }
  if (doc !== undefined) {
    // Everything under `env` and `headers` (MCP server settings) counts as a value to hide.
    const walk = (v: unknown, key: string, all: boolean): unknown => {
      if (typeof v === 'string') return all || (JSON_KEY.test(key) && !TIME.test(v)) ? MARK : v;
      if (Array.isArray(v)) return v.map((x) => walk(x, key, all));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k, all || k === 'env' || k === 'headers')]));
      return v;
    };
    return `${JSON.stringify(walk(doc, '', false), null, 2)}\n`;
  }
  // An env file hides every value, also in a commented line; other files hide the secret-named ones.
  const every = ENV_FILE.test(path);
  const assignment = every ? /^(\s*#?\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*)(.+)$/ : /^(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*)(.+)$/;
  return text.split('\n').map((line) => line
    .replace(assignment, (m, head: string, key: string) => (every || LINE_KEY.test(key) ? head + MARK : m))
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, `$1${MARK}@`)
    .replace(/(\bpassword\s+)\S+/g, `$1${MARK}`)).join('\n');
}
