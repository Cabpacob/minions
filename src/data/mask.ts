// Masks secrets in the files of a data snapshot (docs/design/boxes.md, "Data repository"). It works on bytes and
// keeps every length, so a masked JSONL, JSON or SQLite file stays valid.
import { MIN_MASK_BYTES, valueForms } from '../core/redact.js';

type Pattern = readonly [name: string, re: RegExp, triggers: readonly string[]];

// A quote, possibly backslash-escaped (JSON inside JSON).
const Q = `\\\\*["']`;
const re = (src: string, flags = '') => new RegExp(src, `dg${flags}`);
const KEY = '\\b[A-Za-z0-9_-]*(?:api[_-]?key|apikey|app[_-]?key|client[_-]?secret|secret[_-]?key|access[_-]?key|private[_-]?key|api[_-]?hash|secret|token|passw(?:or)?d|passwd)';
const KEY_TRIGGERS = ['ey', 'EY', 'oken', 'OKEN', 'ecret', 'ECRET', 'ash', 'ASH', 'assw', 'ASSW'];

// The last capture group is the secret value; a pattern runs only when one of its triggers occurs.
export const PATTERNS: readonly Pattern[] = [
  ['private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----([\s\S]{1,10000}?)-----END [A-Z0-9 ]*PRIVATE KEY-----/dg, ['PRIVATE KEY-----']],
  ['anthropic key', /\b(sk-ant-[A-Za-z0-9_-]{24,})/dg, ['sk-ant-']],
  ['openai key', /\b(sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,})/dg, ['sk-']],
  ['github token', /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/dg, ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']],
  ['gitlab token', /\b(glpat-[A-Za-z0-9_-]{20,})/dg, ['glpat-']],
  ['slack token', /\b(xox[abposr]-[A-Za-z0-9-]{10,})/dg, ['xox']],
  ['aws key id', /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/dg, ['AKIA', 'ASIA']],
  ['google api key', /\b(AIza[0-9A-Za-z_-]{35})/dg, ['AIza']],
  ['google oauth token', /\b(ya29\.[A-Za-z0-9_-]{30,})/dg, ['ya29.']],
  ['huggingface token', /\b(hf_[A-Za-z0-9]{30,})/dg, ['hf_']],
  ['stripe key', /\b((?:sk|rk)_live_[A-Za-z0-9]{20,})/dg, ['_live_']],
  ['sendgrid key', /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/dg, ['SG.']],
  ['telegram bot token', /\b(\d{8,10}:AA[A-Za-z0-9_-]{33})/dg, [':AA']],
  ['jwt', /\b(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/dg, ['eyJ']],
  ['npm token', /_authToken\s*=\s*([^\s"'\\]{16,})/dg, ['_authToken']],
  ['url credentials', /[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@"'\\<>]{1,64}:([^\s/@"'\\<>]{3,128})@[A-Za-z0-9][A-Za-z0-9.-]{2,}/dg, ['://']],
  ['authorization header', /[Aa]uthorization\\*["']?\s*[:=]\s*\\*["']?(?:Bearer|Basic|Token|token)\s+([A-Za-z0-9._~+/=-]{16,})/dg, ['uthorization']],
  ['bearer token', /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/dg, ['Bearer']],
  ['cookie header', /\b(?:Set-)?[Cc]ookie\\*["']?\s*:\s*\\*["']?([^\s=;"'\\]+=[^\n"'\\]{8,})/dg, ['ookie']],
  ['secret-named field, quoted', re(`${KEY}${Q}?\\s*[:=]\\s*${Q}([A-Za-z0-9._~+/-]{16,}={0,2})${Q}`, 'i'), KEY_TRIGGERS],
  // A bare value must hold a digit and must not be code: a call (`token = getToken()`) or a property chain.
  ['secret-named field, bare', re(`${KEY}${Q}?\\s*[:=]\\s*((?=[A-Za-z0-9_~+/-]*\\d)[A-Za-z0-9_~+/-]{16,}={0,2})(?![(A-Za-z0-9_~+/=-]|\\.[A-Za-z0-9_])`, 'i'), KEY_TRIGGERS],
  ['env-style secret', /\b([A-Z][A-Z0-9_]{2,48}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?))\s*[=:]\s*[`"']?([^\s"'`\\,;()]{8,})(?=[\s"'`\\,;)]|$)/dg,
    ['TOKEN', 'SECRET', 'PASSW', 'KEY', 'CREDENTIAL']],
  // Only a long value: a session string is a secret, a session name (`MINIONS_SESSION=session:terminal`) is not.
  ['env-style session', /\b([A-Z][A-Z0-9_]{2,48}SESSION)\s*[=:]\s*[`"']?([^\s"'`\\,;()]{32,})(?=[\s"'`\\,;)]|$)/dg, ['SESSION']],
  ['password assignment', re(`(?:^|[^A-Za-z])(?:password|passwd|passwort|passphrase|pwd)${Q}?\\s*[:=]\\s*${Q}([^"'\\\\\\n]{4,128})${Q}`, 'i'),
    ['assw', 'ASSW', 'pwd', 'Pwd', 'PWD', 'assphrase', 'ASSPHRASE']],
  ['password parameter', /(?:[?&;](?:password|passwd|pass|pwd)=|\s--?(?:password|passwd|pass)[= ])([^\s&"'#\\-][^\s&"'#\\]{3,127})/dgi, ['ass', 'ASS', 'pwd', 'PWD']],
  ['password field in a page snapshot', /(?:textbox|searchbox|input)\s+\\*"[^"\\\n]{0,60}(?:[Pp]assw|[Pp]asscode|[Pp]assphrase|PIN)[^"\\\n]{0,60}\\*"(?:\s*\[[^\]\n\\]{0,40}\])*:[ ]?([^\s\\"]{4,200})/dg,
    ['assw', 'asscode', 'assphrase', 'PIN']],
  ['password typed by script', re(`(?:fill|type|pressSequentially|setValue|sendKeys)\\(\\s*${Q}[^"'\\n]{0,120}(?:assw|asscode)[^"'\\n]{0,60}${Q}\\s*,\\s*${Q}([^"'\\\\\\n]{4,128})${Q}`),
    ['assw', 'asscode']],
  ['password field then value', re(`${Q}(?:type|name|label|id|autocomplete|field|key|placeholder|title)${Q}\\s*:\\s*${Q}[^"'\\\\\\n]{0,80}(?:[Pp]assw|PASSW)[^"'\\\\\\n]{0,80}${Q}[^{}\\n]{0,300}?${Q}(?:value|text|answer|current|val|input)${Q}\\s*:\\s*${Q}([^"'\\\\\\n]{4,128})${Q}`),
    ['assw', 'ASSW']],
  ['value then password field', re(`${Q}(?:value|text|answer|current|val|input)${Q}\\s*:\\s*${Q}([^"'\\\\\\n]{4,128})${Q}[^{}\\n]{0,200}?${Q}(?:type|name|label|id|autocomplete|field|key)${Q}\\s*:\\s*${Q}[^"'\\\\\\n]{0,80}(?:[Pp]assw|PASSW)`),
    ['assw', 'ASSW']],
];

const PLACEHOLDER = /^(?:\$\{[^}]*\}?|\$\([^)]*\)?|\$[A-Za-z_][A-Za-z0-9_.]*|<[^>]*>|\[[^\]]*\]|\{\{[^}]*\}\}|x{3,}|\.{3,}|null|undefined|true|false|none|string|required|optional|changeme|change-me|password|passwort|your[-_ ]?(?:password|token|key|secret)[-_a-z]*|process\.env\.[a-z_]+|os\.environ\S*|env\.[a-z_]+|example|dummy|test|testing|secret|token|foo|bar)$/i;

export const isPlaceholder = (v: string): boolean => PLACEHOLDER.test(v) || v.includes('REDACTED') || /^(.)\1*$/.test(v);

export const maskOf = (n: number): string => (n >= 10 ? `[REDACTED${'*'.repeat(n - 10)}]` : '*'.repeat(n));

const latin1 = (s: string) => Buffer.from(s, 'utf8').toString('latin1');

// Encoded forms and, for long values, cut-off copies (first and last 20 characters); longest first.
export function knownForms(values: Iterable<string>): string[] {
  const forms = new Set<string>();
  for (const v of values) {
    if (Buffer.byteLength(v, 'utf8') < MIN_MASK_BYTES || isPlaceholder(v)) continue;
    for (const f of valueForms(v)) forms.add(latin1(f));
    if (v.length >= 40) { forms.add(latin1(v.slice(0, 20))); forms.add(latin1(v.slice(-20))); }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Masks the known values and, unless `shapes` is false, what looks like a token or a password. */
export function maskBuffer(buf: Buffer, forms: readonly string[], shapes = true): { data: Buffer; masked: number } {
  let s = buf.toString('latin1');
  let masked = 0;
  for (const f of forms) {
    if (!s.includes(f)) continue;
    const parts = s.split(f);
    masked += parts.length - 1;
    s = parts.join(maskOf(f.length));
  }
  for (const [, pattern, triggers] of shapes ? PATTERNS : []) {
    if (!triggers.some((t) => s.includes(t))) continue;
    const spans: [number, number][] = [];
    for (const m of s.matchAll(pattern)) {
      const i = m.length - 1;
      const at = m.indices?.[i];
      const value = m[i]?.replace(/["',;.)\]]+$/, '');
      if (!at || !value || value.length < 4 || isPlaceholder(value)) continue;
      spans.push([at[0], at[0] + value.length]);
    }
    if (!spans.length) continue;
    let out = '';
    let pos = 0;
    for (const [from, to] of spans) {
      out += s.slice(pos, from) + maskOf(to - from);
      pos = to;
    }
    s = out + s.slice(pos);
    masked += spans.length;
  }
  return { data: masked ? Buffer.from(s, 'latin1') : buf, masked };
}
