import { describe, expect, it } from 'vitest';
import { isPlaceholder, knownForms, maskBuffer, maskOf } from '../../src/data/mask.js';

// Token-shaped test values are built at run time, so secret scanners do not flag this file.
const tok = (...parts: string[]) => parts.join('');
const mask = (text: string, known: string[] = []) => {
  const r = maskBuffer(Buffer.from(text, 'utf8'), knownForms(known));
  expect(r.data.length).toBe(Buffer.byteLength(text, 'utf8'));
  return { text: r.data.toString('utf8'), masked: r.masked };
};

describe('maskOf', () => {
  it('keeps the length and marks longer values', () => {
    expect(maskOf(4)).toBe('****');
    expect(maskOf(10)).toBe('[REDACTED]');
    expect(maskOf(14)).toBe('[REDACTED****]');
  });
});

describe('known values', () => {
  const secret = tok('s3cr3t-', 'Value-', '0123456789');

  it('masks every copy at the same length', () => {
    const r = mask(`a ${secret} b ${secret}`, [secret]);
    expect(r.text).not.toContain(secret);
    expect(r.masked).toBe(2);
  });

  it('masks the JSON-escaped and base64 forms', () => {
    const quoted = tok('pa"ss', 'word-with-quote');
    const b64 = Buffer.from(secret).toString('base64');
    const r = mask(`${JSON.stringify({ v: quoted })} ${b64}`, [quoted, secret]);
    expect(r.text).not.toContain(JSON.stringify(quoted).slice(1, -1));
    expect(r.text).not.toContain(b64.replace(/=+$/, ''));
  });

  it('masks a cut-off copy of a long value', () => {
    const long = tok('Ab3dEf6hIj9kLm2nOp5', 'qRs8tUv1wXy4zAb7cDe0f');
    const r = mask(`truncated: ${long.slice(0, 25)}…`, [long]);
    expect(r.text).not.toContain(long.slice(0, 20));
  });

  it('leaves values shorter than 8 bytes and placeholders alone', () => {
    expect(mask('pin 1234567 here', ['1234567']).masked).toBe(0);
    expect(knownForms(['changeme', '${API_TOKEN}'])).toEqual([]);
  });

  it('keeps the other bytes of a binary file', () => {
    const buf = Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(secret), Buffer.from([0, 9])]);
    const r = maskBuffer(buf, knownForms([secret]));
    expect(r.data.length).toBe(buf.length);
    expect([...r.data.subarray(0, 4)]).toEqual([0, 1, 2, 255]);
    expect([...r.data.subarray(-2)]).toEqual([0, 9]);
    expect(r.data.includes(secret)).toBe(false);
  });

  it('returns the same buffer when nothing matches', () => {
    const buf = Buffer.from('plain text, nothing to hide');
    expect(maskBuffer(buf, knownForms(['unrelated-secret-value'])).data).toBe(buf);
  });
});

describe('patterns', () => {
  const cases: [string, string, string][] = [
    ['anthropic', tok('key sk-', 'ant-', 'api03-', 'Abc123Def456Ghi789Jkl012Mno345'), tok('sk-', 'ant-', 'api03-')],
    ['github', tok('token gh', 'p_', 'A1b2C3d4'.repeat(5)), 'A1b2C3d4A1b2'],
    ['slack', tok('xo', 'xb-', '1234567890-abcdefghijkl'), '1234567890-abcdefghijkl'],
    ['aws', tok('AK', 'IA', 'ABCDEFGH12345678'), 'ABCDEFGH12345678'],
    ['jwt', tok('ey', 'JhbGciOiJIUzI1NiJ9.', 'ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0.', 'SflKxwRJSMeKKF2QT4fwpM'), 'SflKxwRJSMeKKF2QT4fwpM'],
    ['url credentials', tok('https://ada:', 'Sup3rS3cret', '@example.com/repo.git'), 'Sup3rS3cret'],
    ['bearer', tok('Authorization: Bearer ', 'abcDEF123456ghiJKL789012'), 'abcDEF123456ghiJKL789012'],
    ['env', tok('DATABASE_PASS', 'WORD=', 'hunter2hunter2'), 'hunter2hunter2'],
    ['json field', tok('{"access_', 'token": "', 'abcdefghijklmnop1234"}'), 'abcdefghijklmnop1234'],
    ['password in code', tok('const password = "', 'tr0ub4dor&3', '";'), 'tr0ub4dor&3'],
    ['page snapshot', tok('- textbox "Password" [ref=e12]: ', 'Corr3ctHorse'), 'Corr3ctHorse'],
    ['query parameter', tok('https://example.com/login?user=ada&pass', 'word=', 'Qwerty12345'), 'Qwerty12345'],
  ];
  for (const [name, text, secret] of cases) {
    it(`masks ${name}`, () => {
      const r = mask(text);
      expect(r.text).not.toContain(secret);
      expect(r.masked).toBeGreaterThan(0);
    });
  }

  it('masks the body of a private key and keeps its frame', () => {
    const body = tok('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', '\nBKcwggSjAgEAAoIBAQC7');
    const begin = tok('-----BEGIN ', 'PRIVATE KEY-----');
    const end = tok('-----END ', 'PRIVATE KEY-----');
    const r = mask(`${begin}\n${body}\n${end}`);
    expect(r.text.startsWith(begin)).toBe(true);
    expect(r.text.endsWith(end)).toBe(true);
    expect(r.text).not.toContain('MIIEvQIBADAN');
  });

  it('keeps a JSONL transcript line valid JSON', () => {
    const line = JSON.stringify({ type: 'tool_result', content: tok('export GITHUB_', 'TOKEN=', 'gh', 'p_', 'Zz9Yy8Xx7'.repeat(4)) });
    const r = mask(line);
    expect(r.masked).toBeGreaterThan(0);
    expect(() => JSON.parse(r.text)).not.toThrow();
  });

  it('keeps text around a masked value byte for byte', () => {
    const r = mask(tok('Привет, токен: gh', 'p_', 'Q1w2E3r4T5'.repeat(4), ' — конец'));
    expect(r.text.startsWith('Привет, токен: ')).toBe(true);
    expect(r.text.endsWith(' — конец')).toBe(true);
  });

  it('masks secret keys with a prefix or in camelCase', () => {
    for (const text of [tok('{"peer', 'Token":"', '0123456789abcdef0123456789abcdef"}'), tok('csrf_', 'token: ', 'a1b2c3d4e5f6a7b8c9d0'),
      tok('The to', 'ken: ', 'a1b2c3d4e5f6a7b8c9d0', '. Keep it.'), tok('CHAT_SESS', 'ION=', '1Ab2Cd3Ef4Gh5Ij6Kl7Mn8Op9Qr0St1Uv2Wx3Yz')]) {
      expect(mask(text).masked, text).toBe(1);
    }
  });

  it('leaves code and shell references alone', () => {
    for (const text of ['token = get_token_from_environment()', '{"x-api-key": make_key_value_now()}', 'GEMINI_API_KEY=${GEMINI_API_KEY:-}',
      'GH_TOKEN=$(gh auth token)', 'API_SECRET = load_secret("name")', 'zenity --password --title=sudo',
      'e.ProgressType=e.ProgressToken=e.MessageType1=e.OtherThing2=void 0', 'token=this.state.session1.value',
      'MINIONS_SESSION=session:terminal']) {
      expect(mask(text).masked, text).toBe(0);
    }
  });

  it('leaves placeholders, earlier masks and plain prose alone', () => {
    for (const text of ['API_TOKEN=${API_TOKEN}', 'password: "<your-password>"', 'GITHUB_TOKEN=[REDACTED****]',
      'The password field must be filled in.', 'next_page_token: abcdefghijklmnopqrstu']) {
      expect(mask(text).masked, text).toBe(0);
    }
  });
});

describe('isPlaceholder', () => {
  it('knows variables, markers and repeated characters', () => {
    for (const v of ['${TOKEN}', '<token>', 'REDACTED-X', '********', 'xxxx', 'changeme']) expect(isPlaceholder(v), v).toBe(true);
    for (const v of ['hunter2hunter2', 'Corr3ctHorse']) expect(isPlaceholder(v), v).toBe(false);
  });
});
