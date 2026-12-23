// Text that a program in a terminal hands to the terminal for the clipboard (the escape sequence OSC 52). tmux sends
// it for what was selected in its copy mode and for `tmux load-buffer -w`, which is how Claude Code copies what the
// mouse selected in it.

/**
 * The text in the payload of an OSC 52 sequence, `<which clipboards>;<base64 of the text>`, or null when it holds
 * none: a request to read the clipboard (`?`), an order to empty it, or something that is no base64.
 */
export function copied(payload: string): string | null {
  const at = payload.indexOf(';');
  const data = at < 0 ? '' : payload.slice(at + 1);
  if (data === '?') return null;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))) || null;
  } catch { return null; }
}
