# Web client: copying, files and agent controls (design)

Status: **built.** Live check: `scripts/check-web-client.sh`, 14 of 14 (2026-12-25).

Owner request of 2026-12-12: (1) text in an agent's terminal cannot be selected and copied; (2) files and screenshots
cannot be given to an agent; (3) the page lacks controls: Playwright on and off per project, renaming agents (they
are `agent-1`, `agent-2`, …), and the session title Claude Code makes, to see what each agent works on.

## 1. Selecting and copying

Found by a live check (Claude Code 2.1.346 in tmux with `docker/box/tmux.conf`): Claude Code runs full screen with
the mouse on, selects what is dragged over and copies it with `tmux load-buffer -w`; tmux then sends the text to the
outer terminal as OSC 52. A drag on a screen without the mouse (the trust question) is tmux's own selection, which
ends the same way. The page ignores OSC 52, so nothing reaches the clipboard. No change in tmux is needed.

- `web/app.ts`: an OSC 52 handler on each terminal writes the text to the clipboard. It acts only within a few seconds
  after a mouse button or a key in that terminal, so a box cannot fill the owner's clipboard when it likes; later, the
  terminal offers the text in a bar with a `Copy` button. A request to read the clipboard (`?`) gets no answer.
- The page's own selection (Shift+drag, which xterm.js keeps to itself) is copied on release, by Ctrl+Shift+C, and by
  Ctrl+C while something is selected; without a selection Ctrl+C still goes to the agent.

## 2. Files and screenshots

- Ctrl+V pastes through the browser instead of sending ^V (Claude Code's own image paste reads a clipboard the box
  does not have). A paste with files or an image, a drop on the terminal, and an `Attach` button in the tab bar each
  send the files to the node.
- `POST /api/projects/<id>/agents/<name>/files` with `{ name, data }` (base64), at most 25 MB a file. JSON, so a
  project of another machine gets it through the existing proxy.
- An internal agent's file goes to `/workspace/uploads/<time>-<name>` in its box, written by `docker exec` inside
  the container: a link the box made can only lead inside the box. The data sync saves it with the rest of
  `/workspace` to the private data repository; it is outside the clone, so it is never offered for publishing.
- The external agent's file goes to `<project>/.git/minions-uploads/`: inside its working folder, so it may read it,
  and not seen by git. Created with no-follow and exclusive create.
- The page then types the path into the terminal as a bracketed paste: Claude Code takes the path of an image as an
  image and reads other files on request.

## 3. Agent controls

- **Playwright per project.** A `Playwright: on|off` button next to `Chrome`. Off: internal agents start with the
  box's MCP config without the servers that run Playwright (their command or arguments name it), passed to
  `claude --mcp-config` as JSON. A marker file `no-playwright` in the project's folder of the node; on by default.
  `POST /api/projects/<id>/playwright { on }`, so it works for a project of another machine too. Agents that run keep
  what they started with: the page says so, and stop-then-open restarts one.
- **Renaming.** `POST /api/projects/<id>/agents/<name>/rename { to }`: the key in `agents.json`, and
  `tmux rename-session` when it runs; the open terminal stays attached. Same name rules as for a new agent. A
  `rename` button on the agent's row.
- **Session title.** Claude Code puts the title it makes into the terminal title (`✳ <title>`, a spinner while it
  works) and tmux keeps it as `#{pane_title}`. The agent list reads it together with the session names (the same one
  `docker exec`), drops the mark and Claude Code's default `Claude Code`, and keeps the last title in the node's memory
  for an agent that stopped. The same for the external agent from its tmux on the host. The page shows the title under
  the agent's name and in the tab's tooltip.

## Order, commits and checks

One commit per step, each with unit tests; `npm run typecheck`, `npm run build` and `npm test` pass after each.
Steps: this plan; copying; files; Playwright switch; renaming; titles. Then a live check on a node of its own (not
the owner's running one) where time allows. Nothing is pushed, and the owner's node is not rebuilt or restarted
without the owner's word.

Not in this step: a `minions agent rename` command for the CLI.
