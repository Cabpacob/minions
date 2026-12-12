// The web UI of a minions node: projects and their agents on the left, their terminals on the right.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { copied } from './osc52.js';

interface Agent {
  name: string; running: boolean; cwd: string; /** The coordinator of the minions team, or the log of its workers. */ team?: boolean;
  /** The title Claude Code gave the agent's session: what it works on. */
  title?: string;
}
interface Project {
  projectId: string; name: string; path: string; box: 'running' | 'stopped' | 'down' | 'none' | 'unreachable';
  lastSync: string | null; syncError: string | null; external: boolean; externalTitle?: string; agents: Agent[]; data: boolean;
  /** Set for a project of another machine: that machine's fingerprint and name. */
  peer?: string; machine?: string;
  /** The main repository is public: nothing reaches it until the owner publishes. */
  publish?: boolean;
  /** The owner let the agents of this box use the Chrome of the machine the project is on. */
  hostBrowser?: boolean;
  /** The agents of this box get Playwright's browsers when they start. */
  playwright?: boolean;
}
/** The Playwright extension in this machine's Chrome: whether its token is saved here, and the profile that has it. */
interface Chrome { token: boolean; profile: string | null }
interface PublishFile { path: string; status: 'new' | 'changed' | 'deleted'; kept?: string; suspect?: boolean; binary?: boolean }
interface PublishPlan { repository: string; branch: string; branches: string[]; base: string | null; source: string; files: PublishFile[] }
interface Listing { projects: Project[]; templates: string[]; home: string; waiting?: number; chrome?: Chrome }
interface Tab { key: string; projectId: string; peer: string | undefined; agent: string; title: string; pane: HTMLElement; term: Terminal; fit: FitAddon; ws: WebSocket | null }
interface Machines {
  name: string; lan: { on: boolean; port: number }; waiting: { fingerprint: string; name: string }[];
  machines: { fingerprint: string; name: string; accepted: boolean; address: string | null; projects: Record<string, string> }[];
}

// A project of another machine is reached through this machine's node.
const part = encodeURIComponent;
const at = (p: Project) => (p.peer ? `peers/${part(p.peer)}/projects/${part(p.projectId)}` : `projects/${part(p.projectId)}`);
const keyOf = (p: Project) => `${p.peer ?? 'here'}/${p.projectId}`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: (Node | string)[]) => {
  const node = document.createElement(tag);
  const { class: className, ...rest } = props;
  if (className) node.className = className;
  Object.assign(node, rest);
  node.append(...children);
  return node;
};

let listing: Listing = { projects: [], templates: ['base'], home: '' };
const tabs: Tab[] = [];
let active: Tab | null = null;
const busy = new Set<string>();

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/${path}`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const json = await res.json() as { ok: boolean; data?: T; error?: { message: string; hint?: string } };
  if (!json.ok) throw new Error(`${json.error?.message ?? 'The node refused.'}${json.error?.hint ? `\n${json.error.hint}` : ''}`);
  return json.data as T;
}

const notice = (text = '') => { $('notice').textContent = text; };

// An action on a project: the row dims while it runs, a failure is shown under the list.
async function act(key: string, fn: () => Promise<unknown>): Promise<void> {
  if (busy.has(key)) return;
  busy.add(key);
  notice();
  render();
  try { await fn(); } catch (e) { notice((e as Error).message); } finally { busy.delete(key); await refresh(); }
}

function ago(iso: string | null): string {
  if (!iso) return 'never saved';
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return min < 1 ? 'saved just now' : min < 60 ? `saved ${min} min ago` : min < 1440 ? `saved ${Math.round(min / 60)} h ago` : `saved ${Math.round(min / 1440)} d ago`;
}

// A new name for an internal agent; its open terminal follows it.
function renameAgent(p: Project, name: string): void {
  const to = prompt(`A new name for ${name}: lowercase letters, digits and dashes.`, name)?.trim();
  if (!to || to === name) return;
  void act(`${keyOf(p)}/${name}`, async () => {
    await call('POST', `${at(p)}/agents/${part(name)}/rename`, { to });
    const tab = tabs.find((t) => t.key === `${keyOf(p)}/${name}`);
    if (tab) Object.assign(tab, { key: `${keyOf(p)}/${to}`, agent: to, title: `${p.name} / ${to}` });
  });
}

function agentRow(p: Project, name: string, title: string | undefined, running: boolean, where: string, stop: (() => Promise<unknown>) | null, remove?: () => Promise<unknown>): HTMLElement {
  const open = el('button', { class: 'agent', title: `Open the terminal of ${name}${title ? `\n${title}` : ''}`, onclick: () => openTab(p, name) },
    el('span', { class: `lamp${running ? ' on' : ''}` }), el('span', { class: 'name' }, name), el('span', { class: 'where' }, where));
  const row = el('div', { class: 'row' }, open);
  if (remove) row.append(el('button', { class: 'stop', title: `Give ${name} another name`, onclick: () => renameAgent(p, name) }, 'rename'));
  if (running && stop) row.append(el('button', { class: 'stop', title: `Stop ${name}`, onclick: () => act(`${keyOf(p)}/${name}`, stop) }, 'stop'));
  if (!running && remove) {
    row.append(el('button', { class: 'stop', title: `Take ${name} off the list`, onclick: () => {
      if (!confirm(`Take ${name} off the list? Its dialog stays in the box: another agent can continue it with /resume.`)) return;
      const tab = tabs.find((t) => t.key === `${keyOf(p)}/${name}`);
      if (tab) closeTab(tab);
      void act(`${keyOf(p)}/${name}`, remove);
    } }, 'remove'));
  }
  // The title of its session is on a line of its own, under the buttons too: it is often long.
  return title ? el('div', {}, row, el('button', { class: 'topic', title, onclick: () => openTab(p, name) }, title)) : row;
}

function projectBlock(p: Project): HTMLElement {
  const id = keyOf(p);
  const working = busy.has(id);
  if (p.box === 'unreachable') {
    return el('section', { class: 'project' }, el('h2', {}, el('span', {}, p.name), el('span', { class: 'sync fault' }, `${p.machine} ${p.syncError}`)),
      el('div', { class: 'box none' }, el('div', { class: 'inside' }, el('p', { class: 'hint' }, `This project is on ${p.machine}. Check there that its node runs and lets machines connect, and under Machines that this machine is still paired.`))));
  }
  const sync = el('span', { class: `sync${p.syncError ? ' fault' : ''}`, title: p.syncError ?? '' }, !p.data ? 'no data repository' : p.syncError ? 'save failed' : ago(p.lastSync));
  const up = p.box === 'running';
  const controls = el('div', { class: 'controls' },
    up ? el('button', { disabled: working, onclick: () => act(id, () => call('POST', `${at(p)}/box/down`)) }, 'Stop box')
      : el('button', { disabled: working, onclick: () => act(id, () => call('POST', `${at(p)}/box/up`)) }, 'Start box'),
    el('button', { disabled: working, title: 'Build the image again and start a fresh container', onclick: () => act(id, () => call('POST', `${at(p)}/box/rebuild`)) }, 'Rebuild'),
    el('button', { disabled: working || !p.data, title: 'Save the box to the data repository now', onclick: () => act(id, () => call('POST', `${at(p)}/sync`)) }, 'Save now'));
  if (p.publish) controls.append(el('button', { disabled: working, title: 'Review what the box has that the public repository does not, and publish what you choose', onclick: () => { void publishDialog(p); } }, 'Publish…'));
  const playwright = p.playwright !== false;
  controls.append(el('button', { class: playwright ? 'lit' : '', disabled: working, title: `${playwright ? 'The agents of this box get' : 'The agents of this box do not get'} Playwright: the box's own browser and the way to your Chrome. A change reaches an agent when it starts again (stop, then open it).`,
    onclick: () => act(id, () => call('POST', `${at(p)}/playwright`, { on: !playwright })) }, playwright ? 'Playwright: on' : 'Playwright: off'));
  // Chrome is that of the machine the project is on, and is allowed there.
  if (!p.peer) controls.append(el('button', { class: p.hostBrowser && playwright ? 'lit' : '', disabled: !playwright, title: !playwright ? 'Playwright is off for this box' : p.hostBrowser ? 'The agents of this box may use your Chrome' : 'The agents of this box cannot reach your Chrome', onclick: () => chromeDialog(p) }, p.hostBrowser ? 'Chrome: on' : 'Chrome: off'));
  const inside = el('div', { class: 'inside' });
  if (up) {
    for (const a of p.agents) {
      // The team is stopped through its coordinator, and neither of its two entries is taken off the list here.
      const stop = a.team && a.name !== 'coordinator' ? null : () => call('POST', `${at(p)}/agents/${part(a.name)}/stop`);
      inside.append(agentRow(p, a.name, a.title, a.running, a.team ? (a.name === 'coordinator' ? 'team' : 'team, log only') : '', stop, a.team ? undefined : () => call('POST', `${at(p)}/agents/${part(a.name)}/remove`)));
    }
    inside.append(el('button', { class: 'agent new-agent', disabled: working, onclick: () => act(id, async () => { const r = await call<{ name: string }>('POST', `${at(p)}/agents`, {}); openTab(p, r.name); }) }, '+ New agent'));
  } else {
    inside.append(el('p', { class: 'hint' }, p.agents.length ? `${p.agents.length} agent${p.agents.length > 1 ? 's' : ''} wait for the box to start.` : 'Start the box to create agents in it.'));
  }
  const state = working ? 'working…' : up ? 'box runs' : p.box === 'stopped' ? 'box stopped' : 'box is down';
  return el('section', { class: `project${working ? ' busy' : ''}` },
    el('h2', {}, el('span', { title: p.path }, p.name), sync),
    el('div', { class: 'external' }, agentRow(p, 'external', p.externalTitle, p.external, p.machine ? `on ${p.machine}` : 'on this machine', () => call('POST', `${at(p)}/external/stop`))),
    el('div', { class: 'tether' }),
    el('div', { class: `box ${p.box}` }, el('header', {}, el('span', { class: 'state' }, state), controls), inside));
}

function titleOf(t: Tab): string | undefined {
  const p = listing.projects.find((x) => keyOf(x) === `${t.peer ?? 'here'}/${t.projectId}`);
  return t.agent === 'external' ? p?.externalTitle : p?.agents.find((a) => a.name === t.agent)?.title;
}

function render(): void {
  const list = $('projects');
  list.replaceChildren(...(listing.projects.length ? listing.projects.map(projectBlock)
    : [el('p', { class: 'quiet' }, 'No projects on this machine yet. Create one, or add a folder or a GitHub repository.')]));
  $('tabs').replaceChildren(...tabs.map((t) => el('div', { class: `tab${t === active ? ' active' : ''}` },
    el('button', { onclick: () => show(t), title: titleOf(t) ?? '' }, t.title), el('button', { class: 'close', title: 'Close this terminal (the agent keeps running)', onclick: () => closeTab(t) }, '×'))),
  ...(active ? [el('button', { class: 'attach', title: `Give files to ${active.agent}: their paths are pasted into its dialog. Ctrl+V and dropping files on the terminal do the same.`, onclick: () => $('pick').click() }, 'Attach…')] : []));
  $('empty').style.display = tabs.length ? 'none' : '';
  $('machines').textContent = listing.waiting ? `Machines (${listing.waiting} waiting)` : 'Machines';
}

async function refresh(): Promise<void> {
  try { listing = await call<Listing>('GET', 'projects'); } catch (e) { notice((e as Error).message); }
  render();
}

function connect(t: Tab): void {
  t.pane.querySelector('.lost')?.remove();
  const ws = new WebSocket(`ws://${location.host}/api/term?project=${encodeURIComponent(t.projectId)}&agent=${encodeURIComponent(t.agent)}&cols=${t.term.cols}&rows=${t.term.rows}${t.peer ? `&peer=${part(t.peer)}` : ''}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => t.term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer));
  ws.onopen = () => { void refresh(); };
  ws.onclose = () => {
    if (t.ws !== ws || !tabs.includes(t)) return;
    t.ws = null;
    t.pane.append(el('div', { class: 'lost' }, 'The terminal is disconnected; the agent keeps running if it was started.', el('button', { onclick: () => connect(t) }, 'Reconnect')));
  };
  t.ws = ws;
}

const send = (t: Tab, message: object) => { if (t.ws?.readyState === WebSocket.OPEN) t.ws.send(JSON.stringify(message)); };

// Whether the text is on the clipboard now. A page that the browser does not count as secure has no clipboard at all.
const toClipboard = async (text: string) => { try { await navigator.clipboard.writeText(text); return true; } catch { return false; } };

// Text copied in the terminal goes to the clipboard of the browser. The browser decides whether a page may write
// there unasked: Chrome lets it while the page has the focus, Firefox and Safari only shortly after a click or a
// key. Where it refuses, the terminal shows a bar whose button copies: a click is what the browser waits for. There
// is one clipboard, so a later copy in any terminal takes the place of what an earlier one offers.
async function copy(t: Tab, text: string, onlyOffer = false): Promise<void> {
  const forget = () => { for (const old of document.querySelectorAll('.offer')) old.remove(); };
  forget();
  if (!onlyOffer && await toClipboard(text)) return;
  forget();
  const say = el('span', {}, `Copied in the terminal: ${text.length} character${text.length === 1 ? '' : 's'}. A click puts this on the clipboard.`);
  const bar = el('div', { class: 'offer' }, say,
    el('button', { onclick: () => { void toClipboard(text).then((done) => { if (done) bar.remove(); else say.textContent = 'The browser refused to copy this, even at a click. Check that it lets this page use the clipboard.'; t.term.focus(); }); } }, 'Copy'),
    el('button', { onclick: () => { bar.remove(); t.term.focus(); } }, 'Dismiss'));
  t.pane.append(bar);
}

const COPY_AFTER_TOUCH_MS = 5000;

const MAX_FILE_MB = 25;
const tabAt = (t: Tab) => (t.peer ? `peers/${part(t.peer)}/projects/${part(t.projectId)}` : `projects/${part(t.projectId)}`);
const base64Of = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
  r.onerror = () => reject(r.error ?? new Error(`Cannot read ${file.name}.`));
  r.readAsDataURL(file);
});

// Files for an agent: each goes to where the agent can read it, and its path is pasted into the dialog. Claude Code
// takes the path of an image as that image.
async function attach(t: Tab, files: File[]): Promise<void> {
  const paths: string[] = [];
  for (const f of files) {
    if (f.size > MAX_FILE_MB * 1024 * 1024) { notice(`${f.name} is larger than ${MAX_FILE_MB} MB.`); continue; }
    notice(`Sending ${f.name || 'the pasted image'}…`);
    try {
      paths.push((await call<{ path: string }>('POST', `${tabAt(t)}/agents/${part(t.agent)}/files`, { name: f.name || 'pasted.png', data: await base64Of(f) })).path);
      notice();
    } catch (e) { notice((e as Error).message); }
  }
  if (paths.length && tabs.includes(t)) { t.term.paste(`${paths.join(' ')} `); t.term.focus(); }
}

function openTab(p: Project, agent: string): void {
  const key = `${keyOf(p)}/${agent}`;
  const existing = tabs.find((t) => t.key === key);
  if (existing) return show(existing);
  const pane = el('div', { class: 'terminal-pane' });
  $('stage').append(pane);
  const term = new Terminal({ fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 14, scrollback: 5000, theme: { background: '#0f1720', foreground: '#d7dee6', cursor: '#e8b04a' } });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const t: Tab = { key, projectId: p.projectId, peer: p.peer, agent, title: `${p.name} / ${agent}`, pane, term, fit, ws: null };
  term.onData((data) => send(t, { type: 'input', data }));
  term.onResize(({ cols, rows }) => send(t, { type: 'resize', cols, rows }));
  // The agent may set the clipboard by itself only just after the owner clicked or typed here; later its text is only
  // offered. A click on the offer is none of these, and must not copy the selection in place of what is offered.
  let touched = 0;
  for (const type of ['mousedown', 'mouseup', 'keydown'] as const) {
    pane.addEventListener(type, (e) => {
      if ((e.target as Element).closest('.offer')) return;
      touched = Date.now();
      // What is selected with Shift held is the page's own selection: copied when the button is let go.
      if (type === 'mouseup' && term.hasSelection()) void copy(t, term.getSelection());
    }, true);
  }
  // A paste with files or an image, and files dropped here, are sent to the agent; a paste of text stays the terminal's.
  pane.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    void attach(t, files);
  }, true);
  const carriesFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
  pane.addEventListener('dragover', (e) => { if (!carriesFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; pane.classList.add('drop'); });
  pane.addEventListener('dragleave', () => pane.classList.remove('drop'));
  pane.addEventListener('drop', (e) => {
    pane.classList.remove('drop');
    if (!carriesFiles(e)) return;
    e.preventDefault();
    void attach(t, [...e.dataTransfer!.files]);
  });
  // tmux hands the terminal what was copied in it (OSC 52): a selection made with the mouse in Claude Code or in
  // tmux's copy mode. A request to read the clipboard comes the same way and is never answered.
  term.parser.registerOscHandler(52, (payload) => {
    const text = copied(payload);
    if (text !== null) void copy(t, text, Date.now() - touched > COPY_AFTER_TOUCH_MS);
    return true;
  });
  term.attachCustomKeyEventHandler((e) => {
    // Ctrl+C with the page's selection is the browser's copy; without one it goes to the agent.
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyC' && (e.shiftKey || term.hasSelection())) {
      if (e.shiftKey) { e.preventDefault(); if (e.type === 'keydown' && term.hasSelection()) void copy(t, term.getSelection()); }
      return false;
    }
    // Ctrl+V is the browser's paste, which carries files and images too; ^V would ask a clipboard the box does not have.
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyV') return false;
    // Shift+Enter is a new line in Claude Code, not "send": pass it on as Alt+Enter, which every terminal can say.
    if (e.key !== 'Enter' || !e.shiftKey) return true;
    if (e.type === 'keydown') send(t, { type: 'input', data: '\x1b\r' });
    return false;
  });
  tabs.push(t);
  show(t);
  connect(t);
}

function show(t: Tab): void {
  active = t;
  for (const x of tabs) x.pane.classList.toggle('active', x === t);
  render();
  t.fit.fit();
  t.term.focus();
}

function closeTab(t: Tab): void {
  tabs.splice(tabs.indexOf(t), 1);
  t.ws?.close();
  t.term.dispose();
  t.pane.remove();
  active = tabs.at(-1) ?? null;
  if (active) show(active); else render();
}

const field = (label: string, input: HTMLElement) => el('label', {}, el('span', {}, label), input);

function projectDialog(kind: 'new' | 'add'): void {
  const dialog = $<HTMLDialogElement>('dialog');
  const parent = el('input', { type: 'text', value: localStorage.getItem('parent') ?? listing.home, required: true });
  const error = el('p', { class: 'error' });
  const go = el('button', { class: 'go', type: 'submit' }, kind === 'new' ? 'Create project' : 'Add project');
  const fields: HTMLElement[] = [];
  let payload: () => Record<string, unknown>;
  if (kind === 'new') {
    const name = el('input', { type: 'text', required: true, pattern: '[A-Za-z0-9][A-Za-z0-9._-]*', placeholder: 'my-project' });
    const template = el('select', {}, ...listing.templates.map((t) => el('option', { value: t }, t)));
    const isPublic = el('input', { type: 'checkbox' });
    const approved = el('input', { type: 'checkbox' });
    const files = el('div', { class: 'files', hidden: true },
      el('p', {}, 'A public repository shows these files to everyone:'),
      el('ul', {}, el('li', {}, '.gitignore'), el('li', {}, '.minions/Dockerfile'), el('li', {}, 'README.md')),
      el('label', { class: 'check' }, approved, el('span', {}, 'I have read the list and want them published')));
    isPublic.onchange = () => { files.hidden = !isPublic.checked; };
    fields.push(field('Name (also the name of the GitHub repository)', name), field('Folder to create it in', parent), field('Box image template', template),
      el('label', { class: 'check' }, isPublic, el('span', {}, 'Make the main repository public (the data repository is always private)')), files);
    payload = () => ({ name: name.value.trim(), parent: parent.value.trim(), template: template.value, public: isPublic.checked, approved: approved.checked });
  } else {
    const target = el('input', { type: 'text', required: true, placeholder: 'owner/name, a GitHub URL, or a folder' });
    fields.push(field('Project', target), field('Folder for the clone (or the folder the project is in)', parent));
    fields.push(el('p', { class: 'quiet' }, 'A project that stays on another machine of your network is added under ', el('button', { type: 'button', class: 'link', onclick: () => { dialog.close(); void machinesDialog(); } }, 'Machines'), '.'));
    payload = () => ({ target: target.value.trim(), parent: parent.value.trim() });
  }
  const form = el('form', { method: 'dialog' }, el('h2', {}, kind === 'new' ? 'New project' : 'Add project'), ...fields, error,
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), go));
  form.onsubmit = async (e) => {
    e.preventDefault();
    go.disabled = true;
    error.textContent = kind === 'new' ? 'Creating the repositories and building the box image. The first build takes a few minutes.' : 'Adding the project and starting its box.';
    try {
      localStorage.setItem('parent', parent.value.trim());
      await call('POST', `projects/${kind}`, payload());
      dialog.close();
      await refresh();
    } catch (err) { error.textContent = (err as Error).message; go.disabled = false; }
  };
  dialog.replaceChildren(form);
  dialog.showModal();
}

// The review of a publication: what the box has that the public repository does not. Nothing is ticked at first.
async function publishDialog(p: Project, branch?: string): Promise<void> {
  const dialog = $<HTMLDialogElement>('dialog');
  const close = el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Close'));
  dialog.classList.add('wide');
  dialog.addEventListener('close', () => dialog.classList.remove('wide'), { once: true });
  dialog.replaceChildren(el('h2', {}, `Publish ${p.name}`), el('p', { class: 'quiet' }, 'Reading what the box has that the public repository does not…'), close);
  if (!dialog.open) dialog.showModal();
  let plan: PublishPlan;
  try { plan = await call<PublishPlan>('GET', `${at(p)}/publish${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`); } catch (e) {
    dialog.replaceChildren(el('h2', {}, `Publish ${p.name}`), el('p', { class: 'error' }, (e as Error).message), close);
    return;
  }
  const ticks = new Map<string, HTMLInputElement>(), sure = new Map<string, HTMLInputElement>();
  const text = el('pre', { class: 'diff' }, 'Pick a file name to read the change.');
  const read = async (f: PublishFile) => {
    text.textContent = 'Reading…';
    text.textContent = await call<{ text: string }>('GET', `${at(p)}/publish/diff?base=${part(plan.base ?? '')}&source=${part(plan.source)}&path=${part(f.path)}`).then((r) => r.text || 'Nothing to show as text.', (e: Error) => e.message);
  };
  const row = (f: PublishFile) => {
    const name = el('button', { type: 'button', class: 'link', onclick: () => { void read(f); } }, f.path);
    if (f.kept) return el('div', { class: 'line' }, el('span', {}, name), el('span', { class: 'quiet' }, `stays private: ${f.kept}`));
    const tick = el('input', { type: 'checkbox' });
    ticks.set(f.path, tick);
    const line = el('div', { class: 'line' }, el('label', { class: 'check' }, tick, el('span', {}, name)), el('span', { class: 'quiet' }, f.status === 'new' ? '' : f.status));
    if (!f.suspect) return line;
    const none = el('input', { type: 'checkbox' });
    sure.set(f.path, none);
    return el('div', {}, line, el('label', { class: 'check warn' }, none, el('span', {}, f.binary ? 'It is binary: what is in it cannot be shown here. I know that it holds no secret.' : 'Something in it looks like a token or a password. I read it: it is none.')));
  };
  const added = plan.files.filter((f) => f.status === 'new'), changed = plan.files.filter((f) => f.status !== 'new');
  const message = el('input', { type: 'text', placeholder: 'what this publication is, in one line', required: true });
  const error = el('p', { class: 'error' });
  const go = el('button', { class: 'go', type: 'submit' }, 'Publish the ticked files');
  const all = el('input', { type: 'checkbox', onchange: () => { for (const f of changed) { const t = ticks.get(f.path); if (t) t.checked = all.checked; } } });
  const form = el('form', { method: 'dialog' }, el('h2', {}, `Publish ${p.name} to ${plan.repository}`),
    plan.branches.length > 1 ? field('Branch', el('select', { onchange: (e: Event) => { void publishDialog(p, (e.target as HTMLSelectElement).value); } }, ...plan.branches.map((b) => el('option', { value: b, selected: b === plan.branch }, b)))) : el('p', { class: 'quiet' }, `Branch ${plan.branch}. The repository is public: it gets one commit with exactly the files you tick, as they are shown here.`),
    ...(plan.files.length ? [] : [el('p', {}, 'The box has nothing that the public repository does not.')]),
    ...(added.length ? [el('section', {}, el('h3', {}, 'New files: each needs its own tick'), ...added.map(row))] : []),
    ...(changed.length ? [el('section', {}, el('h3', {}, 'Changes to files that are public already'), el('label', { class: 'check' }, all, el('span', {}, 'all of them')), ...changed.map(row))] : []),
    text, field('Commit message', message), error,
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), go));
  form.onchange = () => { error.textContent = ''; };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const paths = [...ticks].filter(([, t]) => t.checked).map(([path]) => path);
    if (!paths.length) { error.textContent = 'Tick at least one file.'; return; }
    go.disabled = true;
    error.textContent = '';
    try {
      const r = await call<{ published: number; left: number; commit: string }>('POST', `${at(p)}/publish`, { branch: plan.branch, base: plan.base, source: plan.source, paths, notSecret: [...sure].filter(([, t]) => t.checked).map(([path]) => path), message: message.value });
      dialog.replaceChildren(el('h2', {}, `Published to ${plan.repository}`), el('p', {}, `${r.published} file${r.published === 1 ? '' : 's'} as commit ${r.commit.slice(0, 10)} on ${plan.branch}. ${r.left} stay${r.left === 1 ? 's' : ''} private.`), close);
      void refresh();
    } catch (err) { error.textContent = (err as Error).message; go.disabled = false; }
  };
  dialog.replaceChildren(form);
}

// This machine and the others: who may connect, typing a code, and which projects of another machine are shown here.
function chromeDialog(p: Project): void {
  const dialog = $<HTMLDialogElement>('dialog');
  const body = el('div');
  const error = el('p', { class: 'error' });
  const line = (...children: (Node | string)[]) => el('div', { class: 'line' }, ...children);
  let on = p.hostBrowser === true;
  let chrome: Chrome = listing.chrome ?? { token: false, profile: null };
  const run = async (fn: () => Promise<Chrome>) => {
    error.textContent = '';
    try { chrome = await fn(); } catch (e) { error.textContent = (e as Error).message; }
    draw();
    void refresh();
  };
  // One field for the whole dialog: what is typed in it stays when the rest is drawn again.
  const token = el('input', { type: 'password', placeholder: 'the token from the extension\'s page', autocomplete: 'off' });
  function draw(): void {
    body.replaceChildren(
      el('section', {}, el('h3', {}, on ? 'Allowed for this project' : 'Not allowed for this project'),
        el('p', { class: 'quiet' }, 'Every box has a browser of its own inside. Your Chrome is the second one: it has your sign-ins, and an agent that uses it acts on websites as you. An agent reaches it only while you allow it here.'),
        el('button', { class: on ? '' : 'go', onclick: () => run(async () => { const r = await call<Chrome>('POST', `chrome/${part(p.projectId)}`, { on: !on }); on = !on; return r; }) }, on ? 'Stop allowing' : 'Allow your Chrome')),
      el('section', {}, el('h3', {}, 'The Playwright extension, for all projects on this machine'),
        el('p', { class: 'quiet' }, chrome.profile ? `It is in the Chrome profile “${chrome.profile}”.` : 'No Chrome profile on this machine has it. Install “Playwright MCP Bridge” from the Chrome Web Store.'),
        ...(chrome.token
          ? [el('p', { class: 'quiet' }, 'Its token is saved on this machine: Chrome connects without asking you.'),
            el('button', { onclick: () => run(() => call<Chrome>('POST', 'chrome', { token: null })) }, 'Forget the token')]
          : [el('p', { class: 'quiet' }, 'Its token is not saved, so Chrome asks you at each connection. To connect without asking, paste the token the extension shows on its page (after PLAYWRIGHT_MCP_EXTENSION_TOKEN=). It stays on this machine.'),
            line(token, el('button', { onclick: () => run(async () => { const r = await call<Chrome>('POST', 'chrome', { token: token.value }); token.value = ''; return r; }) }, 'Save'))])));
  }
  dialog.replaceChildren(el('h2', {}, `Your Chrome for ${p.name}`), body, error, el('div', { class: 'buttons' }, el('button', { onclick: () => dialog.close() }, 'Close')));
  draw();
  dialog.showModal();
}

async function machinesDialog(): Promise<void> {
  const dialog = $<HTMLDialogElement>('dialog');
  const body = el('div');
  const error = el('p', { class: 'error' });
  let pairing: { id: string; token: string; address: string } | null = null;
  let drawn = '';
  const run = async (fn: () => Promise<unknown>) => {
    error.textContent = '';
    try { await fn(); } catch (e) { error.textContent = (e as Error).message; }
    await draw(true);
  };
  const line = (...children: (Node | string)[]) => el('div', { class: 'line' }, ...children);

  async function draw(force = false): Promise<void> {
    const m = await call<Machines>('GET', 'machines');
    const typing = [...body.querySelectorAll('input')].some((i) => i.value);
    const state = JSON.stringify([m, pairing]);
    if (!force && (state === drawn || typing)) return;
    drawn = state;
    const parts: HTMLElement[] = [el('section', {}, el('h3', {}, `This machine is ${m.name}`),
      el('p', { class: 'quiet' }, m.lan.on ? `Other machines can connect to it on port ${m.lan.port}. Each one needs its code typed here once.` : 'Other machines cannot connect to it.'),
      el('button', { onclick: () => run(() => call('POST', 'machines/lan', { on: !m.lan.on })) }, m.lan.on ? 'Stop letting machines connect' : 'Let machines connect'))];
    if (m.waiting.length) {
      const code = el('input', { type: 'text', placeholder: 'the code that machine shows', autocomplete: 'off' });
      parts.push(el('section', { class: 'asks' }, el('h3', {}, `${m.waiting.map((w) => w.name).join(', ')} asks to connect`),
        el('p', { class: 'quiet' }, 'With its code typed here, that machine can use the projects of this one: start agents and open their terminals.'),
        line(code, el('button', { class: 'go', onclick: () => run(() => call('POST', 'machines/accept', { token: code.value })) }, 'Accept'))));
    }
    if (pairing) {
      parts.push(el('section', {}, el('h3', {}, `Type this code on ${pairing.address}`), el('p', { class: 'token' }, pairing.token),
        el('p', { class: 'quiet' }, 'There: open Machines in its web UI, or run `minions node accept` with the code. It works once, for 10 minutes. Waiting…'),
        el('button', { onclick: () => { pairing = null; void draw(true); } }, 'Stop waiting')));
    } else {
      const address = el('input', { type: 'text', placeholder: 'its name or address in the network', autocomplete: 'off' });
      parts.push(el('section', {}, el('h3', {}, 'Connect to a machine that holds projects'),
        line(address, el('button', { onclick: () => run(async () => { pairing = { ...await call<{ id: string; token: string }>('POST', 'machines/pair', { address: address.value.trim() }), address: address.value.trim() }; }) }, 'Connect'))));
    }
    for (const x of m.machines) {
      const rows: HTMLElement[] = [];
      if (x.address) {
        const theirs = await call<{ projects: { projectId: string; name: string }[] }>('GET', `machines/${part(x.fingerprint)}/projects`).then((r) => r.projects, () => null);
        if (!theirs) rows.push(el('p', { class: 'quiet' }, 'It does not answer now.'));
        for (const r of theirs ?? []) {
          const shown = r.projectId in x.projects;
          rows.push(line(el('span', {}, r.name), el('button', { onclick: () => run(() => call('POST', `machines/${part(x.fingerprint)}/projects${shown ? `/${part(r.projectId)}/remove` : ''}`, shown ? {} : { projectId: r.projectId })) }, shown ? 'Hide here' : 'Show here')));
        }
      }
      parts.push(el('section', {}, el('h3', {}, x.name),
        el('p', { class: 'quiet' }, [x.address ? `Its projects, at ${x.address}:` : '', x.accepted ? 'It may use the projects of this machine.' : ''].filter(Boolean).join(' ')),
        ...rows, el('button', { onclick: () => run(() => call('POST', `machines/${part(x.fingerprint)}/remove`, {})) }, 'Forget this machine')));
    }
    body.replaceChildren(...parts);
    void refresh();
  }

  const timer = window.setInterval(() => {
    void (async () => {
      if (pairing) {
        const r = await call<{ paired: boolean }>('POST', `machines/pair/${part(pairing.id)}`, {}).catch((e: Error) => { error.textContent = e.message; return { paired: true }; });
        if (r.paired) pairing = null;
      }
      await draw();
    })().catch(() => undefined);
  }, 2000);
  dialog.onclose = () => { clearInterval(timer); dialog.onclose = null; };
  dialog.replaceChildren(el('h2', {}, 'Machines'), body, error, el('div', { class: 'buttons' }, el('button', { onclick: () => dialog.close() }, 'Close')));
  await draw(true);
  dialog.showModal();
}

async function start(): Promise<void> {
  const code = /code=([A-Za-z0-9_-]+)/.exec(location.hash)?.[1];
  if (code) {
    history.replaceState(null, '', location.pathname);
    await call('POST', 'login', { code }).catch(() => undefined);
  }
  $('new-project').onclick = () => projectDialog('new');
  $('add-project').onclick = () => projectDialog('add');
  $('machines').onclick = () => { void machinesDialog().catch((e: Error) => notice(e.message)); };
  const pick = $<HTMLInputElement>('pick');
  pick.onchange = () => { const files = [...(pick.files ?? [])]; pick.value = ''; if (active && files.length) void attach(active, files); };
  addEventListener('resize', () => active?.fit.fit());
  await refresh();
  setInterval(() => { if (!document.hidden && !busy.size) void refresh(); }, 5000);
}

void start();
