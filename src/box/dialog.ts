// What an agent's dialog says about its last turn (docs/design/boxes.md, step 2.16): the message it got last, what
// it has said since and whether it still works. Claude Code keeps a dialog as JSON lines, one entry per part of a
// message, and adds kinds of entries from version to version: this reads the end of that file, skips what it does
// not know and takes nothing from an entry that it does not need.

/** `asking`: a question of the agent waits in its terminal for the owner; a message typed now would land in it. */
export type DialogState = 'none' | 'working' | 'waiting' | 'asking';

export interface DialogView {
  state: DialogState;
  /** The message the agent got last, and when. */
  request: { at: string; text: string } | null;
  /** What it has said since then, in order. */
  reply: string[];
  /** Messages typed while it worked that it has not read yet. */
  queued: string[];
  /** When the dialog last moved. */
  at: string | null;
}

interface Block { type?: string; text?: string; name?: string; id?: string; tool_use_id?: string }
interface Entry {
  type?: string; subtype?: string; operation?: string; reason?: string; content?: unknown; timestamp?: string;
  isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean; isApiErrorMessage?: boolean;
  origin?: { kind?: string }; message?: { stop_reason?: string | null; content?: unknown };
}

// What Claude Code writes as a user entry without anyone having said it: a slash command and its output, a notice.
const NOT_SAID = /^\s*<(?:local-command-|command-(?:name|message|args)|bash-(?:input|stdout|stderr)|task-notification|system-reminder)/;
const INTERRUPTED = /^\s*\[Request interrupted by user/;
// Tools whose call is a question in the terminal: the turn goes on only after the owner answered there.
const ASKS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const ENDS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
// Written when a turn is over; the box's own Stop hook makes the first of them certain there.
const TURN_OVER = new Set(['stop_hook_summary', 'turn_duration']);

// A message that was pasted whole is kept inside this pair of tags.
const PASTED = /^<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content(?: id="\1")?>$/;

const blocks = (content: unknown): Block[] => (Array.isArray(content) ? content.filter((b): b is Block => !!b && typeof b === 'object') : []);
const said = (content: unknown): string => {
  const text = (typeof content === 'string' ? content : blocks(content).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n')).trim();
  return PASTED.exec(text)?.[2]?.trim() ?? text;
};

/** Reads the end of a dialog file; `text` may start in the middle of a line. */
export function readDialog(text: string): DialogView {
  const view: DialogView = { state: 'none', request: null, reply: [], queued: [], at: null };
  const open = new Set<string>();
  // Everything that waits to be read, in order: messages, and notices of Claude Code's own (a shell that ended).
  let waiting: string[] = [];
  const got = (at: string, message: string) => {
    view.request = { at, text: message };
    view.reply = [];
    view.state = 'working';
    open.clear();
  };
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let e: Entry;
    try { e = JSON.parse(line) as Entry; } catch { continue; }
    if (!e || typeof e !== 'object' || e.isSidechain) continue;
    const at = typeof e.timestamp === 'string' ? e.timestamp : '';
    if (e.type === 'queue-operation') {
      const content = typeof e.content === 'string' ? e.content.trim() : '';
      if (e.operation === 'enqueue') { if (content) waiting.push(content); }
      else if (e.operation === 'popAll') waiting = [];
      else if (e.operation === 'dequeue' || e.operation === 'remove') {
        // An entry without the text takes the oldest; one whose text was queued before this part of the file, none.
        const i = content ? waiting.indexOf(content) : 0;
        if (i >= 0) waiting.splice(i, 1);
        // Read in the middle of a turn: such a message never becomes a user entry of its own.
        if (e.operation === 'remove' && e.reason === 'absorbed_mid_turn' && content && !NOT_SAID.test(content)) got(at, said(content));
      }
      if (at) view.at = at;
      continue;
    }
    if (e.type === 'system') {
      if (TURN_OVER.has(e.subtype ?? '') && view.state === 'working') view.state = 'waiting';
      if (at && TURN_OVER.has(e.subtype ?? '')) view.at = at;
      continue;
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    if (at) view.at = at;
    const content = e.message?.content;
    if (e.type === 'assistant') {
      for (const b of blocks(content)) {
        if (b.type === 'text' && b.text?.trim()) view.reply.push(b.text.trim());
        if (b.type === 'tool_use' && b.id && ASKS.has(b.name ?? '')) open.add(b.id);
      }
      view.state = e.isApiErrorMessage || ENDS.has(e.message?.stop_reason ?? '') ? 'waiting' : 'working';
      continue;
    }
    if (e.isMeta || e.isCompactSummary) continue;
    const results = blocks(content).filter((b) => b.type === 'tool_result');
    if (results.length) {
      for (const b of results) if (b.tool_use_id) open.delete(b.tool_use_id);
      view.state = 'working';
      continue;
    }
    const message = said(content);
    // A shell of the agent that ended sets it to work again, on the message it had: no new message, and yet a turn.
    if (e.origin?.kind === 'task-notification' || /^\s*<task-notification/.test(message)) { view.state = 'working'; continue; }
    // Newer versions say where an entry comes from; the look of its text has to do for the others.
    if (!message || NOT_SAID.test(message) || (e.origin?.kind !== undefined && e.origin.kind !== 'human')) continue;
    if (INTERRUPTED.test(message)) { view.state = 'waiting'; open.clear(); continue; }
    got(at, message);
  }
  if (view.state === 'working' && open.size) view.state = 'asking';
  view.queued = waiting.filter((q) => !NOT_SAID.test(q)).map(said);
  return view;
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Whether a dialog entry holds this message: Claude Code may have changed its line ends and spaces on the way. */
export const holds = (entry: string, message: string): boolean => {
  const want = flat(message).slice(0, 200);
  return !!want && flat(entry).includes(want);
};
