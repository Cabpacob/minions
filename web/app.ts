// The web UI of a minions node: projects and their agents on the left, their terminals on the right.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';

interface Agent { name: string; running: boolean; cwd: string }
interface Project {
  projectId: string; name: string; path: string; box: 'running' | 'stopped' | 'down' | 'none';
  lastSync: string | null; syncError: string | null; external: boolean; agents: Agent[]; data: boolean;
}
interface Listing { projects: Project[]; templates: string[]; home: string }
interface Tab { key: string; projectId: string; agent: string; title: string; pane: HTMLElement; term: Terminal; fit: FitAddon; ws: WebSocket | null }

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

function agentRow(p: Project, name: string, running: boolean, where: string, stop: (() => Promise<unknown>) | null): HTMLElement {
  const open = el('button', { class: 'agent', title: `Open the terminal of ${name}`, onclick: () => openTab(p, name) },
    el('span', { class: `lamp${running ? ' on' : ''}` }), el('span', { class: 'name' }, name), el('span', { class: 'where' }, where));
  const row = el('div', { class: 'row' }, open);
  if (running && stop) row.append(el('button', { class: 'stop', title: `Stop ${name}`, onclick: () => act(`${p.projectId}/${name}`, stop) }, 'stop'));
  return row;
}

function projectBlock(p: Project): HTMLElement {
  const id = p.projectId;
  const working = busy.has(id);
  const sync = el('span', { class: `sync${p.syncError ? ' fault' : ''}`, title: p.syncError ?? '' }, !p.data ? 'no data repository' : p.syncError ? 'save failed' : ago(p.lastSync));
  const up = p.box === 'running';
  const controls = el('div', { class: 'controls' },
    up ? el('button', { disabled: working, onclick: () => act(id, () => call('POST', `projects/${id}/box/down`)) }, 'Stop box')
      : el('button', { disabled: working, onclick: () => act(id, () => call('POST', `projects/${id}/box/up`)) }, 'Start box'),
    el('button', { disabled: working, title: 'Build the image again and start a fresh container', onclick: () => act(id, () => call('POST', `projects/${id}/box/rebuild`)) }, 'Rebuild'),
    el('button', { disabled: working || !p.data, title: 'Save the box to the data repository now', onclick: () => act(id, () => call('POST', `projects/${id}/sync`)) }, 'Save now'));
  const inside = el('div', { class: 'inside' });
  if (up) {
    for (const a of p.agents) inside.append(agentRow(p, a.name, a.running, '', () => call('POST', `projects/${id}/agents/${a.name}/stop`)));
    inside.append(el('button', { class: 'agent new-agent', disabled: working, onclick: () => act(id, async () => { const r = await call<{ name: string }>('POST', `projects/${id}/agents`, {}); openTab(p, r.name); }) }, '+ New agent'));
  } else {
    inside.append(el('p', { class: 'hint' }, p.agents.length ? `${p.agents.length} agent${p.agents.length > 1 ? 's' : ''} wait for the box to start.` : 'Start the box to create agents in it.'));
  }
  const state = working ? 'working…' : up ? 'box runs' : p.box === 'stopped' ? 'box stopped' : 'box is down';
  return el('section', { class: `project${working ? ' busy' : ''}` },
    el('h2', {}, el('span', { title: p.path }, p.name), sync),
    el('div', { class: 'external' }, agentRow(p, 'external', p.external, 'on this machine', () => call('POST', `projects/${id}/external/stop`))),
    el('div', { class: 'tether' }),
    el('div', { class: `box ${p.box}` }, el('header', {}, el('span', { class: 'state' }, state), controls), inside));
}

function render(): void {
  const list = $('projects');
  list.replaceChildren(...(listing.projects.length ? listing.projects.map(projectBlock)
    : [el('p', { class: 'quiet' }, 'No projects on this machine yet. Create one, or add a folder or a GitHub repository.')]));
  $('tabs').replaceChildren(...tabs.map((t) => el('div', { class: `tab${t === active ? ' active' : ''}` },
    el('button', { onclick: () => show(t) }, t.title), el('button', { class: 'close', title: 'Close this terminal (the agent keeps running)', onclick: () => closeTab(t) }, '×'))));
  $('empty').style.display = tabs.length ? 'none' : '';
}

async function refresh(): Promise<void> {
  try { listing = await call<Listing>('GET', 'projects'); } catch (e) { notice((e as Error).message); }
  render();
}

function connect(t: Tab): void {
  t.pane.querySelector('.lost')?.remove();
  const ws = new WebSocket(`ws://${location.host}/api/term?project=${encodeURIComponent(t.projectId)}&agent=${encodeURIComponent(t.agent)}&cols=${t.term.cols}&rows=${t.term.rows}`);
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

function openTab(p: Project, agent: string): void {
  const key = `${p.projectId}/${agent}`;
  const existing = tabs.find((t) => t.key === key);
  if (existing) return show(existing);
  const pane = el('div', { class: 'terminal-pane' });
  $('stage').append(pane);
  const term = new Terminal({ fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 14, scrollback: 5000, theme: { background: '#0f1720', foreground: '#d7dee6', cursor: '#e8b04a' } });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const t: Tab = { key, projectId: p.projectId, agent, title: `${p.name} / ${agent}`, pane, term, fit, ws: null };
  term.onData((data) => send(t, { type: 'input', data }));
  term.onResize(({ cols, rows }) => send(t, { type: 'resize', cols, rows }));
  // Shift+Enter is a new line in Claude Code, not "send": pass it on as Alt+Enter, which every terminal can say.
  term.attachCustomKeyEventHandler((e) => {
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

async function start(): Promise<void> {
  const code = /code=([A-Za-z0-9_-]+)/.exec(location.hash)?.[1];
  if (code) {
    history.replaceState(null, '', location.pathname);
    await call('POST', 'login', { code }).catch(() => undefined);
  }
  $('new-project').onclick = () => projectDialog('new');
  $('add-project').onclick = () => projectDialog('add');
  addEventListener('resize', () => active?.fit.fit());
  await refresh();
  setInterval(() => { if (!document.hidden && !busy.size) void refresh(); }, 5000);
}

void start();
