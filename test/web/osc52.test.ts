import { describe, expect, it } from 'vitest';
import { copied } from '../../web/osc52.js';

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('copied', () => {
  it('reads the text tmux sends, which names no clipboard', () => {
    expect(copied(`;${base64('git status')}`)).toBe('git status');
  });

  it('reads the text whichever clipboards are named', () => {
    for (const which of ['c', 'p', 's0', 'cps01234567']) expect(copied(`${which};${base64('one\ntwo')}`)).toBe('one\ntwo');
  });

  it('keeps text that is not ASCII, line ends and tabs as they are', () => {
    const text = 'naïve — «привет» 你好 🙂\r\n\tend';
    expect(copied(`;${base64(text)}`)).toBe(text);
  });

  it('reads base64 without its padding or with line breaks in it', () => {
    expect(copied(`c;${base64('ab').replace(/=+$/, '')}`)).toBe('ab');
    expect(copied(`c;${base64('a longer text').replace(/(.{4})/g, '$1\n')}`)).toBe('a longer text');
  });

  it('finds no text in a request to read the clipboard', () => {
    expect(copied('c;?')).toBeNull();
    expect(copied(';?')).toBeNull();
  });

  it('finds no text in an order to empty the clipboard', () => {
    expect(copied('c;')).toBeNull();
    expect(copied(';')).toBeNull();
    expect(copied('')).toBeNull();
    expect(copied('c')).toBeNull();
  });

  it('finds no text in what is no base64', () => {
    for (const data of ['!', 'a', '=abc', 'ab=c', `${base64('x')};${base64('y')}`, 'a-b_', '?x']) expect(copied(`c;${data}`)).toBeNull();
  });

  it('marks the bytes that are no text and keeps the rest', () => {
    expect(copied(`;${Buffer.from([0xff, 0x41, 0xc3]).toString('base64')}`)).toBe('\ufffdA\ufffd');
  });
});
