// Secret files of a box: never part of a data snapshot, but the values in them are masked wherever else they occur
// (docs/design/boxes.md, "Data repository").
import { matchesAny } from '../config/capabilities.js';
import { MIN_MASK_BYTES } from '../core/redact.js';
import { isPlaceholder } from './mask.js';

// Each file holds one value.
const WHOLE = ['**/.local/share/minions/credentials/**', '**/.local/share/minions/projects/*/secrets/**'];
const STRUCTURED = ['**/.credentials.json', '**/.claude.json', '**/.env', '**/.env.*', '**/.git-credentials', '**/.netrc',
  '**/.config/gh/hosts.yml', '**/.docker/config.json'];
// Left out without reading: keys are masked by pattern wherever a copy turns up.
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
      if (typeof v === 'string') { if (JSON_KEY.test(key)) add(v); return; }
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
