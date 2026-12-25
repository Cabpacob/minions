// A stand-in for Claude Code in an agent's tmux session, for scripts/check-box.sh (docs/design/boxes.md, step 2.16).
// It takes a paste as Claude Code does (bracketed), logs what its terminal got, one line per paste or key, and on
// Enter writes the entries of a turn into the dialog file named as its argument: the message, then an answer.
//
//   node agent-stand-in.mjs <dialog file> [log file, default /tmp/talk.log] [answer]
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const [dialog, log = '/tmp/talk.log', answer = 'Merged. The login is check-login-value-7731.'] = process.argv.slice(2);
const START = '\x1b[200~';
const END = '\x1b[201~';
mkdirSync(dirname(dialog), { recursive: true });
const entry = (o) => appendFileSync(dialog, `${JSON.stringify({ timestamp: new Date().toISOString(), isSidechain: false, ...o })}\n`);
const note = (line) => appendFileSync(log, `${line}\n`);

let pending = '';
let pasted = '';
process.stdin.setRawMode(true);
// Ask the terminal for pastes in brackets; tmux adds them only for a program that did.
process.stdout.write('\x1b[?2004h');
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('utf8');
  for (;;) {
    if (pending.startsWith(START)) {
      const end = pending.indexOf(END);
      if (end < 0) return;
      pasted = pending.slice(START.length, end).replace(/\r/g, '\n');
      note(`PASTE ${pasted.replace(/\n/g, '<nl>')}`);
      pending = pending.slice(end + END.length);
    } else if (pending.startsWith('\r')) {
      note('KEY enter');
      pending = pending.slice(1);
      if (!pasted) continue;
      entry({ type: 'user', message: { role: 'user', content: pasted } });
      entry({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] } });
      pasted = '';
    } else if (pending) {
      // Anything else would be a key the message pressed: it is logged, so a check can see it.
      if (START.startsWith(pending)) return;
      note(`RAW ${JSON.stringify(pending[0])}`);
      pending = pending.slice(1);
    } else return;
  }
});
