# Boxes, agents and the private data repository (design)

Status: **design; stage 1 in progress.** Owner requirements of 2026-12-09 and 2026-12-10.

## Requirements

1. One or more projects per machine, on one or more machines in the same local network.
2. Each project is bound to a git repository, public or private.
3. Each project has its own Docker image, one **external agent** (Claude Code started in the project root on the
   host; at most one) and any number of **internal agents** (inside the container).
4. Everything inside the container ends up in git. A public repository gets only information that is not private:
   never documents, agent memory, session logs (even anonymized), scripts made to process private information, or
   anything derived from private information. Private information goes to a separate private repository. The main
   repository plus that one always hold everything needed to move the project to another machine at any moment.
   - Nothing is lost: memories, journals, scripts, records and data are kept.
   - No token or password reaches any repository. Logs that contain one are masked by deterministic code.
   - With a public main repository everything goes to the private one by default; each new file published to the
     public one needs a human approval.
   - Privacy rests on hooks and deterministic code, not on prompts alone.
5. An app, a local web client first: add a project of this or another machine in the network (a machine that adds
   a project of another one creates a token, which is typed on the machine that holds the project), open the
   external agent (starting it when needed), create internal agents, and see each running agent as a real terminal.
6. Tools that create a new project.

## Terms

- **Box**: the project's container, built from the project's own image, plus the host directory that holds
  everything the container and the external agent write: `<project dir>/box`.
- **Node**: the deterministic minions process of a machine. It runs boxes, the data sync and the web UI, and it
  is the only process that pushes.
- **Data repository**: the project's private GitHub repository `<owner>/<repo>-data`.

## Architecture

minions dropped its Docker runtime ([host-only-runtime.md](host-only-runtime.md)). The box brings Docker back one
level up: the box image holds the minions CLI, Claude Code, tmux and Backlog.md, and inside the box minions runs its
host runtime with the Claude Code sandbox off, because the container is the boundary. The machine itself runs only
the node, the external agent and Docker.

- The box's root filesystem is read-only. Everything writable is bind-mounted from `box/internal/` (`home`,
  `workspace`, `tmp`), so `box/internal/` is everything inside the container by construction.
- The external agent runs on the owner's regular Claude login; a sync copies its memory and dialogs into
  `box/external`. It has no Docker socket and no SSH keys; it manages its box through a fixed set of `minions`
  commands. It is told at its start where things are, what each of these commands does and what to do in which
  situation (`templates/box/external-agent.md`, which `minions agent guide` prints): that its commits reach
  GitHub only through the box, how it hands work to an internal agent, and that every box has two browsers, of
  which only the owner allows the second one: it can read that switch (`minions box browser`) and cannot turn it.
- The project's image is `.minions/Dockerfile` in the main repository (`FROM` the minions box image), built by the
  node. It may move Claude Code's folder (`ENV CLAUDE_CONFIG_DIR=...`): minions asks the box where an agent's
  dialog and the login are, and the hook that masks a tool's output reads the login from that folder.
- Every box has two browsers for its agents, as MCP servers of the box image (`/etc/minions/mcp.json`): `browser`,
  a headless Chromium inside the box with an empty profile each time, and `host-browser`, the owner's own Chrome
  (see "Host browser"). A project whose image copies its own `mcp.json` there replaces both. The image also tells
  every agent, in instructions it cannot change (`/etc/claude-code/CLAUDE.md`), what the two are for, that the
  second works only while the owner allows it, and that saving and pushing are done for it.
- A project that needs more than the default container says so in `.minions/box.json`, next to the Dockerfile:
  `memory` and `shm` (sizes like `8g`), `cpus`, `ports` (numbers from 1024; each is published on this machine's
  loopback only, under the same number) and `repo` (one more path at which the project's clone is mounted, for
  example `/app`; agents then start there). Nothing else is accepted, so the file cannot add a mount of the host,
  a capability or a port that other machines reach. A change takes effect at the next `minions box up`, which
  starts a new container.
- Internal agents are plain Claude Code sessions in tmux inside the box. The minions team (coordinator, backlog,
  headless workers) is an option per project, off by default (`minions box team on`): it pays off for long
  unattended work on a code project and costs many administrative model calls on a small task. With it on, the
  coordinator is one more interactive agent, and the log of the workers' dispatcher is a terminal that only shows.
  The team works in a clone of its own inside the box; what it lands on the base branch is brought into the
  project's clone before every save (a fast-forward of a clean clone, nothing else) and travels on from there.
- **From the external agent to an internal one.** The external agent cannot look into the box, and what it
  commits reaches GitHub only once an agent in the box merged it (`minions box push` brings it there as
  `host/<branch>`). `minions agent send <name> <message>` is its way to that agent: the message is typed into the
  agent's terminal, where the owner types, as one paste in brackets followed by Enter; a stopped agent is started
  with the message as its first input. The message begins with a line that says who writes and how the answer is
  read, because an agent whose dialog began on an older image was never told. The answer comes back as text:
  `minions agent read <name>` takes the message the agent got last, what it has said since and whether its turn
  is over from the end of the agent's dialog file, with the box's secrets masked as in a tool's output.
  Typing into a terminal is not a protocol ([coordinator-sessions.md](coordinator-sessions.md) rejected it for
  the team's sessions). Here the terminal is the agent, and the owner's own way to it. What makes it hold:
  `send` reads the dialog afterwards and says whether the agent took the message, has it in its queue behind a
  running turn, or does not show it; control characters are dropped, so nothing in a message is a key; a session
  younger than six seconds is waited for, since Claude Code does not read its terminal that early; and nothing is
  typed while a question of the agent waits for the owner in its terminal, or into a box without a login. The
  team's coordinator is not reached this way.
- **Claude authentication.** Interactive agents (the coordinator, the owner's internal agents, the external agent)
  run on a full `/login`: one per box, kept in the box and never in git. The owner uses Remote Control on them at
  times, and a long-lived token (`claude setup-token`, `CLAUDE_CODE_OAUTH_TOKEN`) cannot do that: it is limited to
  inference, and when the variable is set it wins over the box's login. So that token goes only to the headless
  workers of the minions team, which need one because each runs in a fresh config directory.

## Data repository

- **Always separate and private**, also for private projects. A data branch inside the main repository would
  become public the moment someone made that repository public; a separate one also keeps the main repository's
  clones small and its collaborators away from the data. Not a git submodule: its URL would sit in the main
  repository.
- **Snapshot.** The node walks `box/` and writes one commit per sync with `git fast-import` into
  `<project dir>/data.git`, then pushes it. `.gitignore` files inside the box are never read. Left out:
  nested `.git` directories (their refs travel separately), regenerable paths (a built-in list plus the globs in
  `box/data-exclude`) and SSH and GPG keys. In that list the last line that matches a path decides, and a line
  that starts with `!` keeps what an earlier one left out: `internal/tmp/**` and then
  `!internal/tmp/claude-*/**` save the agents' scratchpads and nothing else of `/tmp`. The built-in list holds
  whatever the file says: such a line does not bring `node_modules` back.
- **Secret files become templates.** Credentials, `.env` files and the minions credential store keep their keys and
  structure and lose every value, so a restore shows what to enter again.
- **Secrets never reach a git object.** Their values are read from the secret files and the project's host secrets.
  Every file is masked byte for byte, keeping its length: the known values and their encoded forms first, then
  token and password patterns. Equal length keeps JSONL, JSON and SQLite files valid.
- **A file that did not change is not read again.** A sync keeps what the last one stored of it and reads the rest;
  a file written in the two seconds before a sync started is read once more by the next one, and a database that is
  open every time. When what is masked changes (the known values, the patterns, the list in `box/data-exact`),
  every file is read again: a value that is known only now may lie in a file that was stored before. One kind of
  value is kept apart: the two tokens of Claude Code's own login, `claudeAiOauth` in a `.credentials.json`, which
  Claude Code gets anew from the server every 8 hours or so. They are masked in every file a sync reads. When they
  are not the ones known at the last snapshot, the sync does not read the box again. It searches the files it kept
  from before for them, with `git grep` over the commit it is about to store, and reads the links again, as git
  does not look into what a link points to. A token that was just made is in none of the kept files. If one of them
  does hold a token, the token is not new, whatever brought it (an older copy of the login file put back, a login
  file that turns up, one that could not be read at the last snapshot), and the sync starts over and reads every
  file. It does the same when the search gives any answer but a plain "no". The search sees a kept file as it was
  stored, with the masks of that time: it finds a token there in each form that is masked (the token, its encoded
  forms, its first and its last 20 characters), not a piece that an earlier mask left of one. Every other value of
  a login file counts like the values of any secret file, the token of another server among them, and so does a
  login token once something else holds it too: another secret file, a host secret of the project.
- **A pattern is a guess.** It also hides what is no secret: a public token in the address of an API, the
  passcode in a meeting link, a test password in an exercise. The files of the box are never changed, so
  nothing is lost while the box lives; a restore brings the masked copy. For working files where that would be a
  loss, the owner lists globs in `box/data-exact`: such a file is saved as it is but for the known values, which
  are masked everywhere. The file is outside `box/internal`, so no agent in the box can write it. Most files a
  pattern changes are dialogs and saved pages, where that costs nothing; a configuration file read by a program
  is where it does (found 2026-12-11).
- Live SQLite databases (with a `-wal` file) are copied with `VACUUM INTO`.
- A file over 95 MB stops the sync and is named (GitHub refuses 100 MB); exclude or remove it.
- The node pushes only after the GitHub API says the data repository is private. An error, `public` or
  `internal` refuses the push.
- A sync runs every 30 minutes, at the end of an agent session and before the box stops.
- After a sync has pushed the box's branches to a private main repository, the owner's checkout follows the branch
  it has checked out, when that takes nothing from it: nothing uncommitted, no commits of its own, no file of the
  owner's in the way. So the project's folder on the host shows what the agents in the box committed. With a public
  main repository the checkout stays at what is public.

## Privacy layers

1. Only the node pushes: the box has no keys; the external agent's sandbox denies `~/.ssh` and `git push`.
2. Everything goes to the data repository by default.
3. A public main repository takes nothing by itself. The owner reviews what the box's branch has that the public
   branch does not, in the web UI or with `minions box publish`, and ticks what to publish: each new file on its
   own, the changes to files that are public already as a group. The node then makes one commit on top of the
   public branch with exactly the ticked files, as they were shown, and pushes it; the branch's own commits stay
   in the data repository, so a file that was added and removed in between is never published. Never published,
   whatever is ticked: `.claude/`, `MEMORY.md`, `*.jsonl`, logs, `.env` files, `user-data/`, `private/`, browser
   snapshots and databases (in any spelling of upper and lower case), a name with control characters, a file too
   large to check, and any file that holds a secret of the project. A file in which something only looks like a
   token or a password, and a binary file, whose content cannot be read in the review, need the owner's word for
   that file. Nothing is published when the public branch got commits since the review.
4. Masking, as above, before anything is written to git.
5. Hooks inside the agents (output masking, git hooks) give early feedback; they are not the boundary.

## Terminals and the web UI

- Each interactive agent runs in a tmux session: the external one on the host (its own tmux socket and a fixed
  session name, so there is never a second one), internal ones inside the box.
- The node bridges a WebSocket to `tmux attach` (or `docker exec -it … tmux attach`) through a pseudo-terminal
  (node-pty); the browser renders it with xterm.js.
- What is copied in a terminal goes to the clipboard of the browser. tmux hands it to the terminal as an escape
  sequence (OSC 52): what was selected in its copy mode, and what `tmux load-buffer -w` loads, which is how Claude
  Code copies what the mouse selected in it. The page puts that text on the clipboard. A browser that lets a page
  write there only shortly after a click or a key (Firefox, Safari) may refuse: the terminal then shows a bar
  whose button copies. The same sequence can ask for the clipboard's content instead; the page never answers, so
  nothing in a box reads what the owner copied.
- The node serves the UI on 127.0.0.1 only.

## Host browser

Some work needs the owner's real Chrome: a search engine that refuses a headless browser, a site the owner is
signed in to. An agent in a box reaches it through the Playwright extension ("Playwright MCP Bridge"), and only
when the owner turned this on for the project on the host (the Chrome switch of the project in the web UI, or
`minions box browser on`; the setting is kept outside the box and is not part of the data repository, so every
machine decides for itself). The switch and the token below are asked of the node of that machine directly: they
are not among what a paired machine may ask.

- In the box, `playwright-mcp --extension --executable-path /usr/local/bin/minions-host-browser` starts a relay on
  a port of the box and asks its "browser" to open the extension's connect page. That stand-in writes the page's
  address to a request file in the box's `/tmp`. Every box has this server, as `host-browser`, with a placeholder
  in the place of the extension's token.
- The node reads the request (a regular file, opened without following a link, its first 8 KiB), and opens the
  page in the Chrome profile that has the extension, when the address is exactly the connect page of that
  extension with a relay on loopback. Any other address is ignored, and so is a second request of the same box
  within three seconds. Whatever else the box puts in the request's place is neither followed nor removed.
- The box keeps its own network. The node listens on a free port of 127.0.0.1 for one minute, carries connections
  to the relay inside the box through `docker exec`, and puts this port into the page's address.
- **The extension's token stays on the host.** With it the extension connects without asking; without it, the
  owner confirms each connection in Chrome. The owner saves it once per machine (`minions box browser token`, or
  the dialog of the Chrome switch), in a file only they can read, and the node puts it into the page's address. The box's server gets a placeholder in
  its place (`PLAYWRIGHT_MCP_EXTENSION_TOKEN=host`), which the node never passes on; so a box has nothing to
  keep, and a project needs no setup of its own. The token is also among the values a data sync masks. A box that does
  hold a token (a project with its own server and `.env`) keeps working on a machine that has saved none.
- **The box is told what became of its request**, in `/tmp/minions-host-browser.status`: not allowed by the owner
  and how they allow it, no Chrome profile with the extension, opened with the token, or opened and waiting for
  the owner to confirm. The server itself only says that the extension did not connect within 30 seconds. The
  file is written under a name the box may have taken for something else, so that name is removed and made anew,
  never followed.

- **Chrome takes files from the box only.** The extension passes on nearly every DevTools command of the relay,
  and Chrome reads a file to upload, a folder for downloads and a `file:` address from its own machine, by path.
  Found 2026-12-11: an upload of `/tmp/x` from a box put the owner's `/tmp/x` into the page, and a path of the
  box that the owner's machine does not have uploaded nothing, without an error. An agent could so send any file
  of the owner to a website. The node therefore does not pipe the relay's bytes: it takes the extension's
  WebSocket itself, opens its own to the relay, and reads every command of the box. A path in a file input, in a
  dragged file, in a download folder or in a `file:` address is read as a path of the box (`/workspace`,
  `/home/agent`, `/tmp`, the project's own path for its clone) and replaced by the file it is on this machine,
  wherever links lead as long as they end inside the box; any other path, and any call that is not one of the four
  the relay makes, is answered with an error and not passed on. So an upload works without a link on the host,
  and a file of the owner outside the box cannot be named.

An agent that may use the owner's Chrome acts on websites as the owner: it reads and does there what the owner
could. That is the purpose, and the reason for the switch. It does not reach the owner's files.

## Other machines in the network

A project stays on the machine that holds its checkout and its box. Another machine of the owner can work with it:
its browser talks to its own node, and that node passes the work on.

- Each node has an Ed25519 key and a self-signed certificate that does not expire; the certificate's fingerprint is
  the machine. Nodes talk mutual TLS, and after a pairing each accepts exactly the other's certificate.
- A node listens for other machines only when its owner turned that on (`minions node lan on`, port 7718). Without
  a pairing a caller can only ask for one.
- Pairing: the connecting machine A reads the certificate of B, makes a code (80 bits, shown as 16 characters, valid
  for 10 minutes) and sends B the value HMAC(code, fingerprint A ‖ fingerprint B). The owner types the code on B.
  B computes the same value from the code, the certificate A presented and its own: when they match, B lets A use
  its projects, and answers A's next question with HMAC(code, "confirm" ‖ both fingerprints), which is how A knows
  that the code was typed on the machine it reached. A machine in the middle shows each side another certificate,
  so the values differ; the code's length stops guessing; a code works once.
- The trust has a direction. The machine whose code was typed (A) may use the projects of the machine it was typed
  on (B): list them, start and stop the box and agents, save, open terminals. It cannot create or add projects
  there, pair other machines or reach anything else of B's node. B gets nothing on A.
- A shows a project of B only after the owner added it; requests and terminals for it go from the browser to A's
  node and from there to B. Either side can forget the other (`minions node unpair`); B then refuses A at once
  and ends the terminals A has open.
- Neither side takes the other's words for more than they are: a code must be a whole code (an empty one pairs
  nothing), ids and agent names from another machine must look like ids and names before they become part of an
  address, and its error codes are passed on only when this node knows them.

## Plan
## Plan

A stage is done only when its live check passes. Each step has automated tests (unit, real git, real containers,
Playwright for the UI), a live check (`scripts/check-<stage>.sh` runs the real scenario on the machine, with Docker,
GitHub and Claude Code, and prints PASS or FAIL per criterion) and negative checks (what is forbidden does not pass).

### Stage 0. Risky assumptions first

- **0.1 Claude Code in a container.** Read-only root; home, workspace and `/tmp` mounted from `box/internal`; the
  container user has the owner's uid. *Check:* a login survives a container restart; files on the host belong to the
  owner; a write outside the mounts fails.
  *Result (2026-12-10):* `scripts/check-box.sh` passes: the image builds, the container is locked down, writes land
  only in `box/internal`, Claude Code's first screen comes up in tmux, and `docker diff` shows nothing but Docker's
  own init file. `/dev/shm` stays an in-memory tmpfs: writable, never persisted. After the owner's `/login`,
  `claude -p` answers before and after a container restart: the login lives in the box.
- **0.2 minions inside the container.** *Check:* a trivial task goes from a request to the coordinator to a commit on
  an `agent/*` branch. Otherwise list what breaks on Linux and decide: fix it, or use plain Claude Code agents first.
  *Result so far (2026-12-10):* inside the box `minions setup --mode independent --yes` and `minions doctor` pass,
  and `minions start` brings the coordinator up in tmux when it gets a pseudo-terminal (`docker exec -d -t`). For
  stage 2: the host-service step fails (no systemd in the container; the node does that job),
  `coordinator.sandbox false` needs `--yes`, and setup reports that the host runtime has no Telegram. With the
  owner logged in, the coordinator starts after three prompts that stage 2 must answer in advance (trust for the
  workspace and the state directory, the bypass-permissions warning), takes a task and files it; the dispatcher then
  stops: workers run in a fresh config directory and need a headless token (`claude setup-token`, stored with
  `minions auth set login --headless-token`). With the token stored and the runtime prepared again
  (`minions start --no-attach` copies it to where the dispatcher reads it), a haiku engineer committed the task on
  an `agent/task-1-…` branch: passed. The coordinator on its default model spent about 530,000 tokens on this
  trivial task and the workers about 42,000, so a box should default to a cheaper coordinator model.
- **0.3 Terminal in the browser.** xterm.js ⇄ WebSocket ⇄ node-pty ⇄ `docker exec … tmux attach`. *Check:* the Claude
  Code UI draws correctly; typing, paste, scrolling back, selecting text, Shift+Enter and resizing work; the dialog
  continues after a page reload.
  *Result (2026-12-10):* a spike with prebuilt node-pty binaries draws Claude Code's screen in colour in headless
  Chromium, passes keys, follows a resize and continues after a reload. With tmux in between, the browser terminal
  has no scrollback of its own: the wheel scrolls tmux's history, a plain drag selects in tmux, and Shift+drag
  selects in the browser within the visible screen. In a logged-in session a paste arrives whole; Shift+Enter
  submits unless the browser client sends Alt+Enter (ESC CR) for it, which the node's client must do.
- **0.4 The data sync against GitHub.** A temporary private repository: `init`, `sync`, clone elsewhere. *Check:*
  the content matches; a push aimed at a public repository is refused.
  *Result (2026-12-10):* passed, 20 criteria of `scripts/check-data.sh`, a restore from GitHub into a fresh data root
  among them.
- **0.5 Masking on real data.** A local snapshot of real Claude Code transcripts, never pushed. *Check:* gitleaks and
  a search for the known tokens find nothing; the owner reviews a sample of what was masked without need.
  *Result (2026-12-10):* `scripts/check-masking.sh` on a real Claude Code directory (about 1,500 files) finds no
  copy of the machine's tokens. gitleaks 8.30 still reports only dated feature-flag names, commit ids, UUIDs and
  dummy values. The run found one miss (secret keys with a prefix or in camelCase, such as `peerToken`) and several
  needless masks (shell references, calls, property chains in minified code); both are fixed and tested. The
  owner's review of a sample is still open.

### Stage 1. Data repository

- **1.1 Done:** masking, secret files, the snapshot, `minions data init|sync|status`.
- **1.2 Done: secret files as templates.** Keys and structure stay, every value is masked; SSH keys stay out.
  *Check:* the snapshot holds `.env` with its keys and no value.
- **1.3 Done: report of what is left out.** `data status` lists the paths and the rule for each. The owner still
  has to confirm the default exclusions: `node_modules`, `.venv`, `__pycache__`, `.gradle`, `~/.cache`, `~/.npm`,
  the tool caches of the agents inside the box, and what Claude Code downloads again by itself (`~/.claude/cache`,
  the account's skills in `~/.claude/skills/synced`, the plugin catalogs in `~/.claude/plugins/marketplaces`).
- **1.4 Done: restore.** `minions data restore` rebuilds an empty box from the data repository, fetching it first,
  drops the Claude login file and names the secrets to enter again. *Check:* box A → sync → restore into an empty
  box B → both trees equal byte for byte, apart from masked spans and excluded paths (`test/boxes/restore.test.ts`,
  with `.gitattributes`, CRLF, binary, executable and symlink entries).
- **1.5 Automatic runs.** Every 30 minutes; at the end of an agent session and before the box stops (wired in stage
  2). *Check:* a fake clock in tests; live, a commit reaches GitHub within a minute of stopping the box.
- **1.6 Done: files saved as they are, `box/data-exact`** (see "Data repository"). *Check:*
  `test/boxes/snapshot.test.ts` (a listed file keeps a look-alike and loses the known value; a secret file stays
  a template; a change of the list reads every file again), and live in `scripts/check-data.sh`: on GitHub the
  listed file has the look-alike and the same line in a file that is not listed is masked.
- **1.7 Done: `!` lines in `box/data-exclude`.** A box's `/tmp` holds the agents' scratchpads next to hundreds of
  folders that test runs leave; with globs that only leave out, the scratchpads could not be saved without the
  rest. *Check:* `test/boxes/snapshot.test.ts` (a kept folder inside an excluded one, a later line that leaves
  part of it out again, the built-in list still in force inside it, repositories found in the same places), and live in
  `scripts/check-data.sh`.
- **1.8 Done: a renewed login does not read the box again.** Claude Code renews the tokens of its login every 8
  hours or so. They were among the values that decide whether the stored copies hold, so the first sync after each
  renewal read and masked the whole box again: 11 and 16 minutes for 10.7 GB in 144,000 files, where a sync takes
  under a minute otherwise (found 2026-12-19). Such a sync now searches the stored copies for the new tokens, half
  a minute there, and reads everything only if it finds one (see "Data repository"). The search runs after the
  commit is written and before the branch moves; a sync cut off in between left a ref that made every later sync
  fail, and the next sync now removes it. *Check:* `test/boxes/snapshot.test.ts`: after a renewal the sync reads
  the login file and what changed, masks the new tokens there and has searched; the sync after it does not search.
  Every file is read again, and the token masked where it lay, when a kept file holds the token of a login file
  that turns up (in base64, as it is in a file of `data-exact`, in a file that is no text), of one that was cut
  short at the sync before, or of an older login file put back; the sync after such a second reading reads nothing.
  Only the login file and the links are read when no kept file holds its token, and a link whose target holds it
  is masked. The cache of an older build, which does not say which tokens it knew, is searched; where there is no
  login token, nothing is. A token that cannot be searched for reads everything, and the search counts a commit that is not
  there or a stored file that git cannot read as a find. Every file is read again without a search when another
  secret file gets a new value, when a renewed token is also in another secret file or among the caller's values,
  and when the token of another server in the login file changes. A file younger than two seconds when a sync
  started is read again by the next one, and a sync goes on after one that was cut off between its commit and the
  branch. `test/data/secret-files.test.ts`: which values of which file are kept apart.

### Stage 2. Box

- **2.1 Done: base image `minions-box`:** pinned Node, git, tmux, Claude Code, Backlog.md and minions from this
  repository, built by `minions box up` when missing.
- **2.2 Done: project image:** `.minions/Dockerfile` (`FROM minions-box`), built on top when the repository has
  one; `minions box rebuild` builds both again without the cache.
- **2.3 Done: `minions box up|down|status|rebuild`.** No privileges, no Docker socket, no keys, resource limits,
  read-only root. *Check:* `scripts/check-box.sh`, 30 criteria: `docker inspect` shows each property, a write
  outside `box/internal` fails, `docker diff` is empty, the project's layer is there, the box survives a new
  container.
- **2.4 Done: project code.** The box has its own clone and exchanges git bundles with the host: `box up` seeds
  the clone at `/workspace/repo` from the owner's checkout, `box pull` brings its branches into the checkout as
  `box/<branch>`, `box push` sends the checkout's branches into it as `host/<branch>`. A sync pushes the clone's
  branches to the main repository, forward only, when GitHub says it is private; nothing goes to a public one
  before stage 6. *Check:* `scripts/check-box.sh` (pull, push) and `scripts/check-data.sh` (a branch reaches a
  private main repository on GitHub and does not reach a public one).
- **2.5 Done: unpushed commits** of every repository inside the box go to the data repository as `code/*`
  branches, through a bundle that git inside the box writes; a repository whose new commits hold a known secret
  value is held back, since a commit cannot be masked. A restore rebuilds each repository and takes back from its
  history the files that the snapshot only masked. *Check:* an unpushed commit and an uncommitted edit survive
  sync → restore (`test/boxes/repos.test.ts`, and live in `scripts/check-box.sh`). Not covered: submodules, and
  secrets that only a pattern would recognise (those pass with the commit).
- **2.6 Done: the minions team inside, as an option per project.** `minions box team on|off` (`src/box/team.ts`).
  Turning it on sets the team's runtime up inside the box on first use (`minions init`, so no system service is
  touched), turns its own sandbox off (the box is the sandbox), gives the coordinator a cheaper model, hands the
  workers' token over on standard input, answers Claude Code's question about the team's folders in advance, and
  starts the coordinator in its tmux session. The owner gives the token of `claude setup-token` once; it is kept
  on the host and never reaches a snapshot. *Check:* the coordinator makes a small change and the commit reaches
  the host. *Result (2026-12-10):* live in a box, the coordinator came up with no question asked; one sentence to
  it became a task, an engineer on the smallest model committed it, the check and a reviewer passed it and the
  team merged it into its base branch, in 45 seconds; the next save brought the commit into the project's clone
  and the data repository, and `minions box pull` into the checkout on the host. The workers' token and the Claude
  login were searched in the snapshot: none. The coordinator and the workers' log opened as tabs in the web UI.
  A first run ended without a result when the account's usage limit was reached mid-task; the team's own retry
  finished it once the limit was lifted.
- **2.7 Done: internal agents:** `minions agent new|list|start|attach|stop`. *Check:* three agents run at once; each
  dialog continues with `--resume` after a box restart; Remote Control connects from an internal agent.
  *Result (2026-12-10):* in a box with the owner's login three agents ran at once, an agent recalled a word after
  `box down` and `box up`, and `/remote-control` reported an active session. The first-run prompts (trust, bypass
  warning, the offer of another permission mode) are answered by the seeded settings.
- **2.8 Done: external agent:** `minions agent external`. It runs on the owner's regular Claude login, in Claude
  Code's sandbox, with `--setting-sources user` so that settings files inside the repository, which internal agents
  can change, are not read. A sync copies its memory and dialogs from the Claude config directory into
  `box/external`. *Check:* a second start attaches to the same session; `git push` and reading an SSH key fail from
  inside it; Remote Control connects. *Result (2026-12-10):* live, a second start found the first; the agent's
  `git push` and `docker ps` were denied, `~/.ssh` was hidden, a write outside the checkout failed and one inside
  worked; its box commands ran through the fixed path of `minions`; `/remote-control` reported an active session;
  its two dialogs reached the snapshot. A PATH entry for `minions` did not reach the agent's shell, hence the
  fixed path.
- **2.9 Done: hooks the agent cannot turn off.** The image holds `/etc/claude-code/managed-settings.json`, which
  Claude Code ranks above every other settings level and which sits on the read-only root: `git push` is denied
  (deny rules hold in every permission mode), a PostToolUse hook replaces a tool's output with a masked copy
  before the model sees it, and a Stop and a SessionEnd hook leave a sync request for the node. A git hook for
  every repository in the box refuses a commit that holds a secret value of the box and then runs the
  repository's own hook. *Result (2026-12-10):* live, an agent in bypass mode saw `API_TOKEN=[REDACTED…]` for
  `cat .env`, its stored dialog held no copy of the value, `git push` was denied "by enterprise managed
  settings", and a commit with the value was refused. The sync request waits for the node of stage 4.
- **2.10 Done: a project's own settings for its container,** `.minions/box.json` (see "Architecture"): limits,
  ports on this machine's loopback, one more path for the clone. The settings a container was started with are
  kept in a label on it, so `box up` starts a new one exactly when they change, and a new agent starts at the
  path that container has. The file is read from the owner's checkout, like the Dockerfile: what an agent commits
  to it takes effect when the checkout has it and the box is started again. *Result (2026-12-11):* live in
  `scripts/check-box.sh` (58 of 58): the clone is at both paths, a new agent starts at the new one, memory, CPUs
  and shared memory are the project's, the port answers on 127.0.0.1 and on no other address of the machine,
  the container is as locked down as before, and a path of the system is refused with the container left running.
  The same script against the build before this step fails seven of these.
- **2.11 Done: an image that moves Claude Code's folder** (`CLAUDE_CONFIG_DIR`, see "Architecture"). Until then
  minions looked for an agent's dialog and for the login in `box/internal/home/.claude` on the host, and the
  output hook read the login from `~/.claude`: in such an image an agent would start a new dialog instead of
  continuing its own, and the login would not be masked in a tool's output. *Result (2026-12-11):* live in
  `scripts/check-box.sh` (60 of 60), in an image with the folder moved: `agent start` continues the dialog kept
  there, and the hook masks a login value kept there.
- **2.12 Done: a project's image is built on this build's box image, named exactly.** Until then `box up` moved
  the tag `minions-box:latest` to its box image and built the project's `FROM minions-box` right after. Found
  2026-12-11: two runs of `scripts/check-box.sh` got a project image on an older box image, with the older
  minions inside, although the tag had just been moved; another build from that tag was running at the time.
  Docker (29.9, buildx 0.33) gives a build that starts while another one runs the image the tag named when that
  one started. So one project's long build, or a second minions on the machine, could put another project on a
  box image that is not its own, without a word. *Fix:* the build gets `--build-context
  minions-box=docker-image://minions-box:<tag>`, and the moving tag is gone (this needs BuildKit, Docker 23 or
  later). *Result:* with two throwaway images, a build started during another one got the old image under the
  moved tag and the right one with the named context; `scripts/check-box.sh` (61 of 61) now compares the layers
  of the project's image with those of the box image.

- **2.13 Done: browsers in every box.** Found 2026-12-11: a project made from a template had no browser at all.
  The way to the owner's Chrome existed on the host, but the box image had neither a server for it nor a word
  about it, and the extension's token had to be put into each project by hand. Agents left with that build
  a way of their own, such as a second Chrome with a debugging port opened to the Docker network and a script to
  start on the host. Now the box image has both servers and says so to every agent, and the token is kept on the host
  (see "Host browser"). *Result:* `scripts/check-box.sh` (65 of 65): a new box lists `browser` and
  `host-browser`, its own browser opens a page, and the instructions are there and cannot be written to. One
  real run on the owner's machine: a new project with no setup of its own opened a page in the owner's Chrome
  in six seconds, with the token saved on the host and found nowhere in the box. The box image grew from 0.75
  to 1.8 GB.

- **2.14 Done: the project's image follows every file of `.minions/`.** Its tag was made from the Dockerfile
  alone, so a change to a file the Dockerfile copies (an `mcp.json`, a start script) left the old image in use
  until someone asked for `box rebuild` (found 2026-12-11). The tag is now made from all files of the folder except `box.json`, which is for the container.
  *Result:* `scripts/check-box.sh` (67 of 67): a change to a copied file alone builds the image again.

- **2.15 Done: the owner's Chrome takes files from the box only** (see "Host browser"). *Result (2026-12-12):*
  `test/box/host-browser.test.ts` (paths written in a dozen ways, links out of the box, both forms of a command,
  the carrier with a stand-in relay); one real run through the owner's Chrome before and after: a file with the
  same path in the box and on the machine came from the machine before and comes from the box now, and
  `/etc/hostname` is refused with a message the agent can act on.

- **2.16 Done: the external agent knows its commands and reaches the internal agents.** Found 2026-12-25 in a
  real project: the external agent wrote a first version in the owner's checkout, on the host, and could neither
  push it nor hand it over. At its start it had been told the names of its commands in one sentence. `--help`,
  and every call with a pipe, ran inside its sandbox and ended in "Cannot find module"; it never ran `box push`
  or `box pull`, not knowing what they do; it read the checkout's `origin/main`, which only a fetch moves, as
  "the node has not pushed"; and it had no way to give an internal agent a task, although its commits reach
  GitHub only after an agent in the box merged them. Now:
  - It is told a guide at its start (see "Architecture"): where things are, each command, and what to do when the
    owner asks for a push, when something has to run in the box, when work is handed over, when the box needs a
    tool, when an agent does not answer and when only the owner can act. A shell hands the guide to Claude Code
    from a file: with it, the start command would be longer than tmux takes (16 KiB).
  - `minions agent send` and `minions agent read` carry a message to an internal agent and its answer back (see
    "Architecture"), and the box image tells every internal agent what such a message is and that nobody but
    them merges `host/<branch>`.
  - Its `minions` says how a call has to be typed when it ran inside the sandbox: there the minions data root is
    hidden, which is what the script tests.

  *Check:* `test/box/dialog.test.ts` (a turn from the message to the answer; a slash command, a notice, a summary
  and a subagent are no message; a turn cut short, ended by an error, or over only by the marks Claude Code
  writes then; a question that waits in the terminal; the queue, with a message read in the middle of a turn; a
  cut first line), `test/box/agents.test.ts` (one paste and Enter, in that order, each message in a buffer of its
  own; the line of the external agent; a stopped agent started with the message; the wait for a new session;
  taken, queued and not shown; control characters; every refusal; reading, waiting and the mask),
  `test/box/external.test.ts` (the guide names every command the agent may run, and the owner's commands without
  the agent's path), `test/boxes/external-launch.test.ts` on a real shell (the whole guide as one argument, the
  caller named, the hint), and live in `scripts/check-box.sh`, where a stand-in for Claude Code takes the place
  of an agent in its tmux session (`scripts/agent-stand-in.mjs`).
  *Result (2026-12-25):* `scripts/check-box.sh` (82 of 82, 15 of them new): in a real box, a message sent right
  after `agent new` is waited for, arrives as one paste with its line ends and Enter after it, is found in the
  dialog and read back with the box's login value masked; a control character in a message presses no key;
  without a login the message is refused; the external agent's Claude Code is started with the whole guide as
  one argument, and its `minions` answers with the hint when the data root is hidden. Two headless runs of
  Claude Code 2.1.358 under the agent's settings (30 calls) showed which calls leave the sandbox: one with a
  message of several lines, or with `;`, `|`, `&&`, `>`, `$HOME`, brackets or Cyrillic inside its quotes, does,
  and so does one with `2>&1` after it; a backtick or `$(…)` anywhere in a call, also inside single quotes,
  keeps it inside, as do `--help` and a pipe. The guide and the hint say so. One real run in a project's box,
  with the owner's login: a new agent took a message sent half a second after `agent new` (seven seconds, six
  of them the wait) and answered, and the answer was read; stopped, it was started with the next message and
  answered that; a message sent during a 20-second command was reported as queued, read by the agent at its
  next step and answered. And one run of the whole chain with the smallest model as the external agent of a
  scratch project, told nothing but the guide and "commit, push to main, hand the project to the internal
  agent": after a first call that the hint corrected, it committed, ran `box push`, sent the agent the branch to
  merge, read the answer and ran `data sync`; with `box pull` it then found that the agent (a stand-in) had not
  merged what it said it had, and reported that. It had also asked the agent to push, which nobody in a box
  can: the guide now says so. Open: the same chain with a real internal agent, and the team's coordinator,
  which takes no message this way.

### Stage 3. Project tools

Done, as `minions project new|add|list|status|remove|doctor` with the templates `base`, `node` and `python`:

- **3.1 `new <name>`** asks the box image template, the visibility of the main repository (private by default) and
  the owner; checks that both names are free before it creates anything; creates the folder and its first commit,
  the main repository, the private `<name>-data`, the box and the image, and syncs once. `--dry-run` shows the plan.
  A public project lists its first files and waits for an approval. A failure half way says what is done and how
  to finish.
- **3.2 `add <path|URL|owner/name>`** adds an existing project; on a machine without a box it restores the one the
  data repository holds, and otherwise continues that repository's snapshots.
- **3.3 `list`, `status`, `remove`;** `remove` never touches GitHub.
- **3.5 `doctor`:** Docker, tmux, the sandbox tools, `gh` and its scopes, SSH to GitHub; per project the box, the
  data repository's visibility, the age of the last sync and the Claude login.

*Check:* `test/boxes/project.test.ts` with a stand-in for GitHub (a taken name refuses before anything is created, a
public project needs the approval, a failure half way names what is done) and `scripts/check-project.sh` live.
*Result (2026-12-10):* live on GitHub and Docker, `project new` created a private project with its box and first
sync, a commit made in the box reached the private main repository on `box down`, and `project add` under a second
data root cloned the project and restored the box with an agent's file and the repository with that commit.

### Stage 4. Node and the local web UI

Done:

- **4.1 `minions node start|status|install|uninstall`:** one process on 127.0.0.1, a systemd user service on
  request; `minions ui` prints a sign-in link that works once; every request needs the node's own Host, a change
  and a terminal also its own origin, and all but the static page the session cookie. The node syncs every
  project every 30 minutes and, at most every 5 minutes, after an agent's turn (the request file of step 2.9).
  An answer that takes longer than two seconds starts with spaces, one every two seconds: Firefox drops a request
  that stays silent for five seconds after a network change, and a container that starts is one (found
  2026-12-11: creating a project in the UI ended with "NetworkError" although the project was made).
- **4.2 Terminal bridge:** WebSocket, a pseudo-terminal (`@lydell/node-pty`, prebuilt), `tmux attach`; opening
  a terminal starts the agent when it is stopped; the browser sends Alt+Enter for Shift+Enter. The team's
  workers are shown through the log of their dispatcher, as a terminal that takes no input.
- **4.3 UI** (`web/`, plain TypeScript bundled with xterm.js): each project is drawn as its box, the external
  agent outside the border and the internal agents inside it; terminals in tabs; dialogs to create and to add a
  project, with the approval of a public project's first files; for a project of this machine a switch for the
  owner's Chrome, whose dialog also says which Chrome profile has the extension and takes its token (see "Host
  browser").
- **4.4 Done: what is copied in a terminal reaches the browser's clipboard.** Found 2026-12-23: text selected with
  the mouse in an agent's terminal could not be pasted anywhere. Claude Code in its fullscreen mode takes the mouse
  and copies a selection with `tmux load-buffer -w`; tmux hands that text to the terminal (OSC 52), as it does for
  a selection in its own copy mode, and xterm.js leaves the sequence to the page, which dropped it. Now the page
  puts the text on the clipboard, offers it with a button where the browser refuses, and does not answer a request
  to read the clipboard (see "Terminals and the web UI"). The clipboard addon of xterm.js would not do (0.2.0): it
  writes only when the sequence names the clipboard `c`, and tmux names none; and it answers a request to read.
  *Result (2026-12-23):* `test/web/osc52.test.ts`, and four new criteria of `scripts/check-ui.sh` (22 of 22, in
  the Chrome of the machine with `PLAYWRIGHT_CHANNEL=chrome`): what `tmux load-buffer -w` loads in the box is on
  the clipboard of the page; when the browser refuses, the bar shows and its button copies; a later copy takes the
  bar away; after `tmux refresh-client -l` the page sends nothing back and the clipboard is as it was. The page
  before the change fails the first of them, and each of four deliberate breaks of the new code fails at least
  one. Not checked by a script: the mouse in Claude Code itself.

*Check:* `test/node/` (sign-in codes, Host, origin, cookie, the terminal upgrade, the sync loop),
`scripts/check-node.sh` live and `scripts/check-ui.sh` in headless Chromium (needs Playwright, which is no
dependency of the repository). *Result (2026-12-10):* live, the node refused a browser without a session, a foreign
Host and a foreign origin, signed in with a code once, started a box and an agent through the API and showed the
agent's screen over WebSocket; in headless Chromium the UI listed the project, created an agent with one click,
took Shift+Enter as a new line and opened the external agent's terminal. *Result (2026-12-11), the owner's
Chrome:* `scripts/check-node.sh` (25 of 25) with a stand-in for Chrome: while the project is not allowed, an
agent's call is answered in the status file and nothing is opened; once the owner allowed it and saved a token
through the API, the node opened the connect page in the profile that has the extension, with the host's token in
place of the box's placeholder and a port that reached the relay inside the box; the token was nowhere in the
box. Eight of these nine fail on the build before.

### Stage 5. Other machines

Done, except the check on two real machines:

- **5.1 Identity and pairing** (`src/node/peers.ts`): the certificate is written by the node itself (no openssl);
  the code, both proofs and the pinned TLS connection.
- **5.2 Listener, API and proxy** (`src/node/lan.ts`): the TLS listener for paired machines, `/api/machines` for
  the owner's browser, `/api/peers/<machine>/projects/...` and the terminal WebSocket passed on to the other node.
- **5.3 Commands and UI:** `minions node lan|machines|pair|accept|unpair`, `minions project add <name> --machine`,
  and "Machines" in the web UI: letting machines connect, typing a code, connecting to a machine, showing its
  projects, forgetting it.

*Check:* `test/node/peers.test.ts` (certificate, pinned TLS, a wrong, late and reused code, a machine in the
middle, a node that cannot prove the code), `test/boxes/lan.test.ts` (two nodes in one process) and
`scripts/check-lan.sh` live. *Result (2026-12-10):* live, with two nodes and two data roots on one machine, 18
criteria passed: no listener until asked for, a stranger's certificate and no certificate refused, a wrong and a
reused code refused, the right code paired, the connecting node started the other's box, created an agent and
showed its terminal, could not reach the other node's own settings, and was refused at once after `unpair`. In
headless Chromium the same pairing went through both web UIs. Open: two real machines (addresses, firewall).

### Stage 6. Publishing to a public repository

Done, except the check against a real public repository:

- **6.1 Review and publication** (`src/data/publish.ts`): the plan (what differs, what stays private and why), the
  text of a change, and the publication as one commit by the owner. The request names the two commits that were
  reviewed, so the content is fixed by its hashes, not by "the latest".
- **6.2 Where it is approved:** `minions box publish` asks at a terminal, file by file; the web UI has "Publish…"
  on a project whose last save said the main repository is public. There is no stored approval that could be
  forged: the publication is the approved request itself, and only a signed-in browser or a terminal can make it.
  Agents reach neither: the box has no path to the node, and the external agent's sandbox cannot read the node's
  directory or push. Each publication is written to `publications.jsonl` in the project's directory on the host.

*Check:* `test/boxes/publish.test.ts`, against a local repository standing in for the public one. *Result
(2026-12-10):* an unticked file, a refused path, a secret of the project (also with the owner's "it is none"), a
file that was not in the review, a secret in the message and a private or unknown repository were all refused;
a look-alike went out only with the owner's word for that file; a review stayed valid when the box moved on and
published the reviewed content; a public branch that moved stopped the publication; the public repository got
one commit and none of the box's own. The dialog was driven in headless Chromium with canned answers. Open: the
same on a temporary public repository on GitHub.

### Stage 7. Moving

Done on one machine; a second real machine is open.

`minions project add <owner>/<name>` under another data root clones the main repository, takes the box from the
data repository, builds the image, starts the container and names the secrets to enter again.

*Result (2026-12-10), with a real private project of the owner:* of 378 files in the box, 377 came back; the one
left out was the Claude login. Ten files differed from the original: the settings file with the account and its
three backups, the `.env` and two session keys (templates), and the host agent's session log and two files of a
downloaded skill (masked values). Every session log of the box, the agents' memory, the settings, the prompt
history and the file history were identical byte for byte; the repository had the same commit, branch and remote
and a clean working tree; the image had the project's tools. With a login entered again the agent continued its
dialog, including what was said in it that day. The rehearsal could push nothing: its remotes were removed first.
It led to two refinements: a point in time under a secret-sounding key is no longer hidden, and what Claude Code
downloads again by itself is left out of the snapshots.

### Stage 8. Acceptance

One action and its expected result for every requirement, run first by the implementer and then by the owner:
[boxes-acceptance.md](boxes-acceptance.md). The implementer's run is done (2026-12-10: 117 criteria of five live
checks, 15 of the UI check, the masking check on real data, the rehearsal of a move); the owner's is open.

## Possible later improvements

- **Move away from tmux.** tmux is a second terminal between Claude Code and the browser: scrolling back, selecting
  text and some keys behave differently from a plain terminal. A small holder process of our own (it owns the
  agent's pseudo-terminal, logs its output and relays it unchanged) would remove that layer. tmux stays for now:
  the minions coordinator starts in it.

Not in scope: one project running on two machines at once; hosts other than GitHub. Linux comes first; macOS
support is dropped wherever it gets in the way.
