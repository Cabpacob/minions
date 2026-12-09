# Boxes, agents and the private data repository (design)

Status: **design; phase 1 in progress.** Owner requirements of 2026-12-09.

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
- The external agent keeps its Claude Code state in `box/external/claude` (its `CLAUDE_CONFIG_DIR`). It has no
  Docker socket and no SSH keys; it manages its box through a fixed set of `minions` commands.
- The project's image is `.minions/Dockerfile` in the main repository (`FROM` the minions box image), built by the
  node.
- The minions team (coordinator, backlog, headless workers) keeps working inside the box. The coordinator and the
  agents the owner creates are interactive internal agents; headless workers are shown as read-only logs.

## Data repository

- **Always separate and private**, also for private projects. A data branch inside the main repository would
  become public the moment someone made that repository public; a separate one also keeps the main repository's
  clones small and its collaborators away from the data. Not a git submodule: its URL would sit in the main
  repository.
- **Snapshot.** The node walks `box/` and writes one commit per sync with `git fast-import` into
  `<project dir>/data.git`, then pushes it. `.gitignore` files inside the box are never read. Left out:
  nested `.git` directories (their refs travel separately), regenerable paths (a built-in list plus the globs in
  `box/data-exclude`) and secret files (credentials, `.env`, the minions credential store, SSH keys).
- **Secrets never reach a git object.** Their values are read from the secret files and the project's host secrets.
  Every file is masked byte for byte, keeping its length: the known values and their encoded forms first, then
  token and password patterns. Equal length keeps JSONL, JSON and SQLite files valid.
- Live SQLite databases (with a `-wal` file) are copied with `VACUUM INTO`.
- A file over 95 MB stops the sync and is named (GitHub refuses 100 MB); exclude or remove it.
- The node pushes only after the GitHub API says the data repository is private. An error, `public` or
  `internal` refuses the push.
- A sync runs every 30 minutes, at the end of an agent session and before the box stops.

## Privacy layers

1. Only the node pushes: the box has no keys; the external agent's sandbox denies `~/.ssh` and `git push`.
2. Everything goes to the data repository by default.
3. Publishing to a public main repository is a human-approved diff; each new file is approved on its own; memory,
   transcripts, `.claude/`, logs and data paths are refused even when approved; the secret check runs again.
4. Masking, as above, before anything is written to git.
5. Hooks inside the agents (output masking, git hooks) give early feedback; they are not the boundary.

## Terminals and the web UI

- Each interactive agent runs in a tmux session: the external one on the host (its own tmux socket and a fixed
  session name, so there is never a second one), internal ones inside the box.
- The node bridges a WebSocket to `tmux attach` (or `docker exec -it … tmux attach`) through a pseudo-terminal
  (node-pty); the browser renders it with xterm.js.
- The node serves the UI on 127.0.0.1 only.

## Other machines in the network

- Each node has a self-signed certificate; its fingerprint is the machine's id. Nodes talk mutual TLS with pinned
  fingerprints.
- To add a project of machine B, machine A creates a one-time token (about 80 bits, valid for 10 minutes) and sends B
  a request carrying HMAC(token, fingerprint A ‖ fingerprint B). The owner types the token on B; B checks the HMAC and
  trusts A. The binding to both fingerprints stops a man in the middle; the token's length stops guessing.
- The browser talks only to its own node, which proxies to paired nodes.

## Phases

1. Data repository: snapshot, masking, the private check and the push (`minions data init|sync|status`).
2. Box: image, mounts, minions inside, internal agents in tmux, the external agent, nested repository refs.
3. Node and the local web UI: projects, agents, terminals.
4. Pairing and proxying between machines.
5. Publishing to public repositories with approvals; restoring a project from its repositories on a new machine.

Not in scope: one project running on two machines at once; hosts other than GitHub. Linux comes first; macOS
support is dropped wherever it gets in the way.
