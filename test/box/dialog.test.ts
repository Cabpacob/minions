import { describe, expect, it } from 'vitest';
import { holds, readDialog } from '../../src/box/dialog.js';

// Entries as Claude Code 2.1 writes them: one line per part of a message, each with the message's stop reason.
const at = (s: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, s)).toISOString();
const user = (s: number, content: unknown, more: object = {}) => JSON.stringify({ type: 'user', timestamp: at(s), isSidechain: false, message: { role: 'user', content }, ...more });
const said = (s: number, parts: object[], stop: string | null = 'tool_use', more: object = {}) =>
  JSON.stringify({ type: 'assistant', timestamp: at(s), isSidechain: false, message: { role: 'assistant', stop_reason: stop, content: parts }, ...more });
const text = (t: string) => ({ type: 'text', text: t });
const tool = (id: string, name = 'Bash') => ({ type: 'tool_use', id, name, input: {} });
const result = (id: string) => [{ type: 'tool_result', tool_use_id: id, content: 'done' }];
const queue = (s: number, operation: string, content?: string, more: object = {}) => JSON.stringify({ type: 'queue-operation', operation, timestamp: at(s), ...(content === undefined ? {} : { content }), ...more });
const system = (s: number, subtype: string) => JSON.stringify({ type: 'system', subtype, timestamp: at(s), isSidechain: false });
const read = (...lines: string[]) => readDialog(`${lines.join('\n')}\n`);

describe('readDialog', () => {
  it('knows nothing of an agent without a dialog', () => {
    expect(readDialog('')).toEqual({ state: 'none', request: null, reply: [], queued: [], at: null });
  });

  it('follows a turn from the message to the answer', () => {
    const turn = [user(1, 'Merge host/main into main.'), said(2, [{ type: 'thinking', thinking: '…' }]), said(2, [text('I look at the branches first.')]), said(3, [tool('t1')])];
    expect(read(...turn)).toMatchObject({ state: 'working', request: { at: at(1), text: 'Merge host/main into main.' }, reply: ['I look at the branches first.'], at: at(3) });
    expect(read(...turn, user(4, result('t1')))).toMatchObject({ state: 'working', at: at(4) });
    const over = read(...turn, user(4, result('t1')), said(5, [{ type: 'thinking', thinking: '…' }], 'end_turn'), said(5, [text('Merged: main is at 867f4be.')], 'end_turn'));
    expect(over).toMatchObject({ state: 'waiting', request: { text: 'Merge host/main into main.' }, reply: ['I look at the branches first.', 'Merged: main is at 867f4be.'], at: at(5) });
  });

  it('takes the text of a message that came with a picture', () => {
    expect(read(user(1, [{ type: 'image', source: {} }, text('What is on it?')])).request).toEqual({ at: at(1), text: 'What is on it?' });
  });

  it('takes a message that was pasted whole out of the tags Claude Code keeps it in', () => {
    const pasted = '\n\n<pasted_content id="20be">\n[Message from the project\'s external agent]\n\nMerge host/main into main.\n</pasted_content id="20be">';
    expect(read(user(1, pasted)).request).toEqual({ at: at(1), text: '[Message from the project\'s external agent]\n\nMerge host/main into main.' });
    // A paste inside a message of the owner's own words stays as it was written.
    const mixed = 'Look at this:\n<pasted_content id="aa11">\nlog line\n</pasted_content id="aa11">';
    expect(read(user(1, mixed)).request?.text).toBe(mixed);
  });

  it('starts anew with every message', () => {
    const v = read(user(1, 'first'), said(2, [text('one')], 'end_turn'), user(3, 'second'), said(4, [text('two')], 'end_turn'));
    expect(v).toMatchObject({ state: 'waiting', request: { at: at(3), text: 'second' }, reply: ['two'] });
  });

  it('does not take a slash command, its output, a notice or a summary for a message', () => {
    const v = read(user(1, 'the real one'), said(2, [text('answer')], 'end_turn'),
      user(3, '<local-command-caveat>The command below was run directly…</local-command-caveat>', { isMeta: true }),
      user(3, '<command-name>/model</command-name>\n            <command-message>model</command-message>'),
      user(3, '<local-command-stdout>Set model to Opus</local-command-stdout>'),
      user(5, 'This session is being continued from a previous conversation…', { isCompactSummary: true }));
    expect(v).toMatchObject({ state: 'waiting', request: { text: 'the real one' }, reply: ['answer'] });
  });

  it('leaves out what a subagent said', () => {
    const v = read(user(1, 'go'), said(2, [tool('t1', 'Agent')]), user(3, 'inner task', { isSidechain: true }), said(4, [text('inner answer')], 'end_turn', { isSidechain: true }));
    expect(v).toMatchObject({ state: 'working', request: { text: 'go' }, reply: [] });
  });

  it('sees a turn that the owner cut short or that an error ended', () => {
    expect(read(user(1, 'go'), said(2, [tool('t1')]), user(3, '[Request interrupted by user for tool use]'))).toMatchObject({ state: 'waiting', request: { text: 'go' } });
    expect(read(user(1, 'go'), said(2, [text('API Error: usage limit reached')], null, { isApiErrorMessage: true }))).toMatchObject({ state: 'waiting', reply: ['API Error: usage limit reached'] });
  });

  it('takes the end of a turn from the marks Claude Code writes then, when the message itself does not say', () => {
    const open = [user(1, 'go'), said(2, [text('done')], null)];
    expect(read(...open).state).toBe('working');
    expect(read(...open, system(3, 'stop_hook_summary'), system(3, 'turn_duration'))).toMatchObject({ state: 'waiting', at: at(3) });
    expect(read(...open, system(3, 'away_summary')).state).toBe('working');
  });

  it('says when a question waits in the terminal for the owner', () => {
    const asked = [user(1, 'plan it'), said(2, [text('One thing first.')]), said(2, [tool('q1', 'AskUserQuestion')])];
    expect(read(...asked)).toMatchObject({ state: 'asking', reply: ['One thing first.'] });
    expect(read(...asked, user(9, result('q1'))).state).toBe('working');
    expect(read(user(1, 'plan it'), said(2, [tool('p1', 'ExitPlanMode')])).state).toBe('asking');
    // A tool that runs is no question.
    expect(read(user(1, 'go'), said(2, [tool('t1')])).state).toBe('working');
  });

  it('keeps what was typed while the agent worked until the agent read it', () => {
    const busy = [user(1, 'long task'), said(2, [tool('t1')])];
    expect(read(...busy, queue(3, 'enqueue', 'also do this')).queued).toEqual(['also do this']);
    // Read at the next step of the same turn: it never becomes a user entry of its own.
    const absorbed = read(...busy, queue(3, 'enqueue', 'also do this'), queue(4, 'remove', 'also do this', { reason: 'absorbed_mid_turn' }), said(5, [text('Doing that as well.')]));
    expect(absorbed).toMatchObject({ state: 'working', queued: [], request: { at: at(4), text: 'also do this' }, reply: ['Doing that as well.'] });
    // Read as the next turn's message.
    const next = read(...busy, queue(3, 'enqueue', 'then this'), said(4, [text('done')], 'end_turn'), queue(5, 'dequeue'), user(5, 'then this'));
    expect(next).toMatchObject({ state: 'working', queued: [], request: { at: at(5), text: 'then this' } });
    // Taken back into the input line by the owner.
    expect(read(...busy, queue(3, 'enqueue', 'a'), queue(3, 'enqueue', 'b'), queue(4, 'popAll', 'a\nb')).queued).toEqual([]);
    // Queued before this part of the file began: nothing else is taken off for it.
    expect(read(queue(3, 'enqueue', 'kept'), queue(4, 'remove', 'older', { reason: 'absorbed_mid_turn' })).queued).toEqual(['kept']);
  });

  it('does not take a notice of Claude Code for a message, in the queue or out of it', () => {
    const notice = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
    const turn = [user(1, 'sleep, then say slept'), said(2, [tool('t1')]), user(3, result('t1')), said(4, [text('It runs in the background.')], 'end_turn')];
    expect(read(...turn, queue(5, 'enqueue', notice), queue(5, 'enqueue', 'a real one')).queued).toEqual(['a real one']);
    // The notice is read first, as it came first: the message stays.
    const v = read(...turn, queue(5, 'enqueue', notice), queue(5, 'enqueue', 'a real one'), queue(6, 'dequeue'), user(6, notice, { origin: { kind: 'task-notification' } }), said(7, [text('slept')], 'end_turn'));
    expect(v).toMatchObject({ state: 'waiting', queued: ['a real one'], request: { text: 'sleep, then say slept' }, reply: ['It runs in the background.', 'slept'] });
    // Where an entry says that no person wrote it, its text is not looked at.
    expect(read(...turn, user(6, 'A shell of yours ended.', { origin: { kind: 'task-notification' } })).request?.text).toBe('sleep, then say slept');
    expect(read(...turn, user(6, 'A note of Claude Code.', { origin: { kind: 'system' } }))).toMatchObject({ state: 'waiting', request: { text: 'sleep, then say slept' } });
    expect(read(...turn, user(6, 'next', { origin: { kind: 'human' } })).request?.text).toBe('next');
    // Such a notice sets the agent to work again, on the message it had: its turn is not over until it answered.
    expect(read(...turn, user(6, notice, { origin: { kind: 'task-notification' } }))).toMatchObject({ state: 'working', reply: ['It runs in the background.'] });
    expect(read(...turn, user(6, notice)).state).toBe('working');
  });

  it('skips a first line that was cut, and entries it does not know', () => {
    const v = readDialog(`"cut":true,"message":{"content":"half a line"}}\n${JSON.stringify({ type: 'data-flow-records', records: [] })}\nnot json\n${user(1, 'whole')}\n${JSON.stringify({ type: 'attachment', attachment: { type: 'x' } })}\n`);
    expect(v).toMatchObject({ state: 'working', request: { text: 'whole' } });
  });
});

describe('holds', () => {
  it('finds a message whose line ends and spaces changed on the way', () => {
    expect(holds('[Message from the external agent]\n\nMerge  host/main\r\ninto main.', 'Merge host/main\ninto main.')).toBe(true);
    expect(holds('Merge host/dev into main.', 'Merge host/main into main.')).toBe(false);
    expect(holds('anything', '   ')).toBe(false);
  });
});
