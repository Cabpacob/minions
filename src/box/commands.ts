import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import type { Command } from 'commander';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { emit } from '../core/output.js';
import { projectPaths } from '../core/paths.js';
import { dataSync } from '../data/sync.js';
import { exists } from '../core/fsutil.js';
import { registerPublish } from '../data/publish-cli.js';
import { projectForPath } from '../host/registry.js';
import { readlineIO } from '../host/wizard.js';
import { agentList, agentNew, agentRead, agentRemove, agentSend, agentStart, agentStop, attachArgs, describeRead } from './agents.js';
import { boxDown, boxGit, boxState, boxUp, containerName } from './box.js';
import { boxPull, boxPush } from './exchange.js';
import { externalAttachArgs, externalRunning, externalStart, externalStop, projectGuide } from './external.js';
import { chromeProfile, hostBrowserEnabled, hostBrowserToken, setHostBrowser, setHostBrowserToken } from './host-browser.js';
import { saveBox } from './save.js';
import { COORDINATOR, saveTeamToken, teamAttachArgs, teamDisable, teamEnable, teamOn, teamRunning, WORKERS } from './team.js';

export function register(program: Command): void {
  const box = program.command('box')
    .description('The project\'s container: its own image, a read-only root, everything writable in the box directory (docs/design/boxes.md)');

  for (const [name, rebuild, description] of [
    ['up', false, 'Build the image when it is missing and start the container (no change when it already runs on the current image)'],
    ['rebuild', true, 'Build the box image and the project\'s .minions/Dockerfile again without the cache and start a fresh container'],
  ] as const) {
    box.command(name).description(description).action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await boxUp(ref.projectId, ref.repoPath, { rebuild });
      emit(r, { json, human: () => `${r.name}: ${r.started ? 'started' : 'already running'} on ${r.image}.${r.seeded ? '\nThe project was cloned into the box at /workspace/repo.' : ''}` });
    }));
  }

  box.command('down')
    .description('Stop and remove the container, then sync the data repository when one is set up; the box directory stays')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const data = await exists(projectPaths(ref.projectId).dataGitDir);
      // The repositories inside the box can be read only while it runs: take their commits before it stops.
      if (data && (await boxState(ref.projectId))?.running) await saveBox(ref.projectId, ref.repoPath, { push: false }).catch(() => undefined);
      const r = await boxDown(ref.projectId);
      let sync: string | undefined;
      if (data) sync = await dataSync(ref.projectId, { repoPath: ref.repoPath }).then((s) => `data synced${s.pushed ? ' and pushed' : ''}`, (e: Error) => `data sync failed: ${e.message}`);
      emit({ ...r, sync }, { json, human: () => `${r.name}: ${r.stopped ? 'stopped' : 'was not running'}${sync ? `; ${sync}` : ''}.` });
    }));

  box.command('status')
    .description('Show whether the container runs and on which image')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const s = await boxState(ref.projectId);
      const r = { name: containerName(ref.projectId), state: s ? (s.running ? 'running' : 'stopped') : 'missing', image: s?.image ?? null, boxDir: projectPaths(ref.projectId).boxDir };
      emit(r, { json, human: () => `${r.name}: ${r.state}${r.image ? ` on ${r.image}` : ''}\nBox: ${r.boxDir}` });
    }));

  box.command('browser [state]')
    .description('Let the agents of this box use your Chrome through the Playwright extension (`on`), stop that (`off`), or show the setting. `token` saves the extension\'s token on this machine, for all projects: with it Chrome connects without asking you')
    .option('--stdin', 'with `token`: read it from piped input instead of asking for it')
    .option('--clear', 'with `token`: forget the saved token')
    .action(action(async (state: string | undefined, o: { stdin?: boolean; clear?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (state === 'token') {
        if (o.clear) await setHostBrowserToken(null);
        else if (o.stdin) {
          let text = '';
          for await (const chunk of process.stdin) text += chunk;
          await setHostBrowserToken(text);
        } else {
          if (!process.stdin.isTTY || json) throw new MinionsError('PRECONDITION', 'There is no terminal to ask for the token.', 'Pipe it in: `minions box browser token --stdin`.');
          const io = readlineIO();
          try {
            await setHostBrowserToken((await io.secret?.('Paste the token from the Playwright extension\'s page in Chrome (nothing is shown): ')) ?? '');
          } finally { io.close?.(); }
        }
        const saved = !!(await hostBrowserToken());
        emit({ token: saved }, { json, human: () => (saved ? 'The token is saved on this machine: Chrome connects to an allowed box without asking.' : 'No token is saved: Chrome asks you at each connection.') });
        return;
      }
      const ref = await projectForPath(process.cwd());
      if (state !== undefined && state !== 'on' && state !== 'off') throw new MinionsError('PRECONDITION', `'${state}' is neither on, off nor token.`);
      if (state) await setHostBrowser(ref.projectId, state === 'on');
      const [on, token, profile] = [await hostBrowserEnabled(ref.projectId), !!(await hostBrowserToken()), await chromeProfile()];
      emit({ hostBrowser: on, token, profile }, { json, human: () => [
        on ? 'The agents of this box may connect to your Chrome through the Playwright extension.' : 'The agents of this box cannot reach your Chrome. Allow it with `minions box browser on`.',
        profile ? `The extension is in the Chrome profile "${profile}".` : 'No Chrome profile on this machine has the extension: install "Playwright MCP Bridge" from the Chrome Web Store.',
        token ? 'Its token is saved here: Chrome connects without asking.' : 'Its token is not saved here, so Chrome asks you at each connection: save it once with `minions box browser token`.',
      ].join('\n') });
    }));

  box.command('team [state]')
    .description('The minions team inside this box, for long unattended work: a coordinator that plans and headless workers that do the tasks. `on` sets it up and starts it, `off` stops it, without an argument it shows the setting')
    .option('--token-stdin', 'with `on`: read the workers\' token (of `claude setup-token`) from piped input instead of asking for it')
    .action(action(async (state: string | undefined, o: { tokenStdin?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      if (state !== undefined && state !== 'on' && state !== 'off') throw new MinionsError('PRECONDITION', `'${state}' is neither on nor off.`);
      if (state === 'on') {
        const tokenFile = join(projectPaths(ref.projectId).secretsDir, 'claude-headless-token');
        if (o.tokenStdin) {
          let text = '';
          for await (const chunk of process.stdin) text += chunk;
          await saveTeamToken(ref.projectId, text);
        } else if (!(await exists(tokenFile)) && process.stdin.isTTY && !json) {
          const io = readlineIO();
          try {
            const token = await io.secret?.('The team\'s workers need a token of their own. Run `claude setup-token` in another terminal and paste what it prints (nothing is shown): ');
            if (token) await saveTeamToken(ref.projectId, token);
          } finally { io.close?.(); }
        }
        const r = await teamEnable(ref.projectId);
        emit(r, { json, human: () => `The team is on${r.first ? ' (set up for the first time)' : ''}. Its coordinator is the agent \`coordinator\` of this box: \`minions agent attach coordinator\`, or its tab in the web UI.` });
        return;
      }
      if (state === 'off') await teamDisable(ref.projectId);
      const on = await teamOn(ref.projectId);
      const running = on && await teamRunning(ref.projectId);
      emit({ on, running }, { json, human: () => (on ? `The team is on; its coordinator ${running ? 'runs' : 'does not run (it starts when you open it)'}.` : 'The team is off.') });
    }));

  registerPublish(box);

  box.command('pull')
    .description('Fetch the branches of the project clone in the box into this checkout as box/<branch> (nothing else here changes)')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await boxPull(ref.projectId, ref.repoPath);
      emit(r, { json, human: () => (r.branches.length ? `Fetched from the box: ${r.branches.join(', ')}. Merge one with \`git merge ${r.branches[0]}\`.` : 'The box has no commits to fetch yet.') });
    }));

  box.command('push')
    .description('Send the branches and tags of this checkout into the project clone in the box as host/<branch> (the agents merge them there)')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await boxPush(ref.projectId, ref.repoPath);
      emit(r, { json, human: () => `Sent to the box: ${r.branches.join(', ') || 'nothing'}.` });
    }));

  const agent = program.command('agent')
    .description('Internal agents: Claude Code sessions in tmux inside the box, each with a name and a dialog that survives a box restart; `send` and `read` pass messages to and from one');

  agent.command('new [name]')
    .description('Create an agent (agent-1, agent-2, ... without a name) and start it in the project clone inside the box')
    .action(action(async (name: string | undefined, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await agentNew(ref.projectId, name);
      emit(r, { json, human: () => `${r.name}: started. Attach with \`minions agent attach ${r.name}\`.` });
    }));

  agent.command('list')
    .description('List the external agent and the internal agents, and whether each one runs')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = { external: { running: await externalRunning(ref.projectId), cwd: ref.repoPath }, internal: await agentList(ref.projectId) };
      emit(r, { json, human: () => [`external  ${r.external.running ? 'running' : 'stopped'}  ${r.external.cwd}`, ...r.internal.map((a) => `${a.name}  ${a.running ? 'running' : 'stopped'}  ${a.cwd}`)].join('\n') });
    }));

  agent.command('start <name>')
    .description('Start a stopped agent without attaching; its dialog continues where it stopped')
    .action(action(async (name: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await agentStart(ref.projectId, name);
      emit(r, { json, human: () => `${r.name}: ${r.started ? (r.resumed ? 'started, dialog continued' : 'started') : 'already running'}.` });
    }));

  agent.command('attach <name>')
    .description('Open the agent\'s terminal here, starting the agent when it is stopped (detach with Ctrl-b d)')
    .action(action(async (name: string) => {
      requireMode('host');
      const ref = await projectForPath(process.cwd());
      await agentStart(ref.projectId, name);
      const args = name === COORDINATOR || name === WORKERS ? await teamAttachArgs(ref.projectId, name) : attachArgs(ref.projectId, name);
      const [code] = await once(spawn('docker', args, { stdio: 'inherit' }), 'close');
      process.exitCode = typeof code === 'number' ? code : 1;
    }));

  agent.command('external')
    .description('Open the project\'s one external agent: Claude Code in this checkout on the host, sandboxed, without keys or git push; starts it when it is not running (detach with Ctrl-b d)')
    .option('--no-attach', 'start it without opening its terminal')
    .option('--stop', 'stop it')
    .action(action(async (o: { attach: boolean; stop?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      if (o.stop) {
        const r = await externalStop(ref.projectId);
        emit(r, { json, human: () => `external: ${r.stopped ? 'stopped' : 'was not running'}.` });
        return;
      }
      const r = await externalStart(ref.projectId, ref.repoPath);
      if (!o.attach || json) {
        emit(r, { json, human: () => `external: ${r.started ? 'started' : 'already running'}.` });
        return;
      }
      const [code] = await once(spawn('tmux', externalAttachArgs(ref.projectId), { stdio: 'inherit' }), 'close');
      process.exitCode = typeof code === 'number' ? code : 1;
    }));

  agent.command('send <name> <message...>')
    .description('Type a message into an internal agent\'s terminal, as you would there, starting the agent when it is stopped; says whether the agent took it. This is how the external agent hands work to an internal one')
    // A message may begin with a dash.
    .allowUnknownOption()
    .action(action(async (name: string, words: string[], _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      // The external agent's own `minions` says who calls; the agent that gets the message is then told.
      const r = await agentSend(ref.projectId, name, words.join(' '), process.env.MINIONS_EXTERNAL_AGENT === '1' ? { from: 'external' } : {});
      emit(r, { json, human: () => ({
        taken: `${r.name}: ${r.started ? 'was stopped and started with the message' : 'took the message'}. Read its answer with \`minions agent read ${r.name} --wait 100\`.`,
        queued: `${r.name}: is in the middle of a turn; the message waits in its queue and is read at its next step. See \`minions agent read ${r.name}\`.`,
        unconfirmed: `${r.name}: the message was ${r.started ? 'given to the started agent' : 'typed into its terminal'}, but its dialog does not show it. The terminal may hold something that waits for the owner: see \`minions agent read ${r.name} --screen\`.`,
      }[r.delivery]) });
    }));

  agent.command('read <name>')
    .description('Show the message an internal agent got last, what it has said since and whether it still works, from its dialog')
    .option('--wait <seconds>', 'answer once its turn is over, or after this many seconds')
    .option('--screen', 'also show its terminal as it is now')
    .action(action(async (name: string, o: { wait?: string; screen?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const seconds = o.wait === undefined ? 0 : Number(o.wait);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) throw new MinionsError('PRECONDITION', `'${o.wait}' is not a number of seconds from 0 to 3600.`);
      const ref = await projectForPath(process.cwd());
      const r = await agentRead(ref.projectId, name, { waitMs: seconds * 1000, screen: !!o.screen });
      emit(r, { json, human: () => describeRead(r) });
    }));

  agent.command('guide')
    .description('Print what this project\'s external agent is told at its start: where things are, what each of its commands does and what to do in which situation')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const guide = await projectGuide(ref.projectId, ref.repoPath);
      emit({ guide }, { json, human: () => guide.trimEnd() });
    }));

  agent.command('stop <name>')
    .description('Stop the agent\'s session; the agent and its dialog stay and start again with attach or start')
    .action(action(async (name: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await agentStop(ref.projectId, name);
      emit(r, { json, human: () => `${r.name}: ${r.stopped ? 'stopped' : 'was not running'}.` });
    }));

  agent.command('remove <name>')
    .description('Take an agent off the list, stopping it first; its dialog stays in the box and can be continued from another agent with /resume')
    .action(action(async (name: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const r = await agentRemove(ref.projectId, name);
      emit(r, { json, human: () => `${r.name}: removed from the list.` });
    }));
}
