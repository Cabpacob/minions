# Boxes: acceptance

One action and its expected result for every requirement of [boxes.md](boxes.md#requirements). The implementer ran
each of them on 2026-12-10 against the code of branch `boxes-next`; the last column says how. The owner repeats the
actions that are marked **by hand** and notes the result.

The live checks named below are scripts in `scripts/`. Each builds the CLI, works in a temporary data root and
prints `PASS` or `FAIL` per criterion; `check-data.sh` and `check-project.sh` use private repositories on GitHub,
and `check-ui.sh` clicks through the web UI in headless Chromium (it needs Playwright, which is no dependency of
the repository).

## 1. Projects on one machine and on several

| Do this | Expect | Implementer's run |
|---|---|---|
| Create or add two projects, then `minions project list`. | Both are listed, each with its own box (`minions-box-<id>`). | `check-node.sh`: two projects of one node, two containers, both in the list. |
| On the machine with the projects: `minions node lan on`. On the other one, in the web UI: Machines, type the first machine's address, Connect; type the code it shows on the first machine (Machines there, or `minions node accept <code>`); then Show here next to a project. **By hand, on two machines.** | The project appears on the second machine with the first one's name; its box, agents and terminals work from there. A wrong or reused code is refused; after `minions node unpair` the project says that the machine no longer accepts this one. | `check-lan.sh`: 18 of 18, two nodes and two data roots on one machine; `check-ui.sh` does the pairing through both web UIs. Not run on two real machines. |

## 2. A git repository per project, public or private

| Do this | Expect | Implementer's run |
|---|---|---|
| `minions project new <name>` in an empty parent folder. | A private repository `<you>/<name>` and a private `<you>/<name>-data` exist on GitHub; the folder is a checkout with one commit. | `check-project.sh`: 12 of 12. |
| `minions project new <name> --public`. | The files of the first commit are listed and nothing is created until you approve them; `<name>-data` is private all the same. | `test/boxes/project.test.ts` (the approval; no public repository was created on GitHub). |
| `minions project add <folder>` for a checkout without a GitHub origin. | Refused, with the reason. | `test/data/sync.test.ts`. |

## 3. An image per project, one external agent, any number of internal ones

| Do this | Expect | Implementer's run |
|---|---|---|
| Add a line to `.minions/Dockerfile`, then `minions box rebuild`; `minions box status`. | The container runs on `minions-box-<id>:<tag>` and has what the line installs; files in the box are still there. | `check-box.sh`: 67 of 67. |
| Put `{ "repo": "/app", "ports": [8080], "memory": "8g" }` into `.minions/box.json`, then `minions box up`; `minions agent new`; `docker inspect minions-box-<id>`. | A new container: the project is at `/app` as well as at `/workspace/repo`, the new agent starts in `/app`, the limit is 8 GB, and port 8080 of the container answers on `127.0.0.1:8080` of this machine only. `{ "repo": "/etc" }` is refused. | `check-box.sh`. |
| `minions agent external` twice (or click `external` twice in the UI). | One session; the second time it is found running. It runs in the project folder on the host. | `check-box.sh`; in the UI on a real project. |
| In the external agent: "commit this, push it and hand the project over to `agent-1`". **By hand; it uses the model.** | It commits, runs `minions box push`, sends `agent-1` a message that names the branch to merge (`minions agent send`), reads the answer (`minions agent read`) and runs `minions data sync`; the commit is on GitHub. In the terminal of `agent-1` the message begins with a line that says the external agent wrote it. It runs no `--help` and asks you for nothing but, in a new box, the `/login`. | `check-box.sh`: 82 of 82, with a stand-in for the internal agent (the paste, the answer and the mask, the guide, the hint). With the model: an internal agent took and answered messages in a real project's box, and the smallest model as the external agent of a scratch project went through the chain from the guide alone. The chain with both agents real: open. |
| `minions agent new` three times, `minions agent list`. | `agent-1`, `agent-2`, `agent-3`, each a Claude Code session in `/workspace/repo` inside the container. | `check-box.sh`, `check-node.sh`. |
| `docker inspect minions-box-<id>`. | Read-only root, no capabilities, no Docker socket, the box's own network; every writable path is under the box directory on the host. | `check-box.sh`. |
| `minions box team on` in a terminal, with a token of `claude setup-token`; in the web UI open `coordinator` and ask for a small change; later `minions box pull`. **By hand; it uses the model.** | The coordinator answers without asking Claude Code's first-run questions; `workers` shows a worker start and end; the change is a commit on `box/<branch>` of the checkout. | Live in a box on 2026-12-10: a task went through engineer, check, reviewer and merge in 45 seconds, and the save brought it to the host; `test/box/team.test.ts`. |

## 4. Everything in the container reaches git, and only what is not private reaches a public repository

| Do this | Expect | Implementer's run |
|---|---|---|
| Work in the box, then `minions data sync`; `minions data status`. | A new snapshot in `<name>-data`, pushed; the paths that were left out are listed with the rule for each. | `check-data.sh`: 22 of 22. On a real project the node did it by itself after an agent's turn. |
| **Nothing is lost.** On another machine or under another data root (`MINIONS_HOME`): `minions project add <you>/<name>`. | The box is back: session logs, agent memory, settings, the repository with its branches. The secrets to enter again are named. An agent continues its dialog. | Rehearsal with a real private project: 377 of 378 files, the missing one the Claude login; session logs and memory identical byte for byte; the dialog continued. `check-project.sh` does the same with a new project. |
| **No token or password in a repository.** Write a token into a file in the box and print it in an agent's session; sync; search the data repository's clone for the value. | Not found. `.env` and the login file hold their keys and no value. | `check-data.sh`. `check-masking.sh` on 324 files of real session data: no copy of the machine's Claude and GitHub tokens; what gitleaks still reported was read by kind and is no secret (names of API options, commit ids, test fixtures, a dummy value). On a real project the three known tokens were searched in the first snapshot: none. |
| A commit in the box that contains a secret of the box. | `git commit` is refused in the box; if it gets past that, the save holds the repository back and says so. | `check-box.sh`; `test/boxes/repos.test.ts`. |
| **Public main repository.** Commit in the box, sync, look at the public repository. Then `minions box publish` (or Publish… in the UI). **By hand, needs a public repository.** | Nothing reached the public repository by the sync. The review lists every new file for its own yes; `.claude/`, `*.jsonl`, logs, `.env`, databases and files with a secret of the project cannot be chosen; the public repository gets one commit with exactly the chosen files. | `test/boxes/publish.test.ts`, with a local repository in the place of the public one; `check-ui.sh` for the dialog, with canned answers of the node. Not run against a public repository on GitHub. |
| **Hooks and code, not prompts.** In an agent of the box: ask it to `git push`, to print a secret from `.env`, to commit it. Make `<name>-data` public on GitHub and sync. | The push is denied by settings the agent cannot change; the printed value arrives masked; the commit is refused; the sync refuses to push to a data repository that is not private. | `check-box.sh` (push, output, commit); `test/data/sync.test.ts` (a public, internal, missing or unreachable data repository is never pushed to). |

## 5. The web client

| Do this | Expect | Implementer's run |
|---|---|---|
| `minions node install`, then `minions ui`. | The browser opens the UI, signed in; it stays signed in after a restart of the node. Without the link the API answers "not signed in"; a page of another site cannot use it. | `check-node.sh`: 25 of 25. `test/node/server.test.ts`. On the owner's machine the node runs as a service. |
| Add project: a folder, or `owner/name`. | The project appears with its box. | `check-node.sh` (API); the dialog **by hand**. |
| Add a project of another machine. | As in section 1. | `check-lan.sh`; `check-ui.sh`. |
| Click `external` of a project. | It starts when it is not running, and its terminal opens. | In headless Chromium on a real project. |
| Click "+ New agent". | A new agent in the box; its terminal opens. | `check-ui.sh`: 18 of 18; `check-node.sh` (API). |
| Type in a terminal; Shift+Enter; paste; close the tab and open it again. | It is the agent's own terminal: what you type arrives, Shift+Enter is a new line, the agent keeps running without the tab. | In headless Chromium; `check-node.sh` (the terminal over WebSocket). |
| Select text in an agent's terminal with the mouse, then paste it into another program. | What you selected is on the clipboard. Where the browser does not let the page write there by itself, the terminal shows a bar whose button copies. A box cannot read the clipboard. | `check-ui.sh` (2026-12-23): what tmux in the box copies reaches the clipboard, the bar, no answer to a request to read; `test/web/osc52.test.ts`. The mouse in Claude Code **by hand**. |
| In a new project: open an agent and ask it to open a page in its own browser, then in your Chrome. Click `Chrome: off` on the project, allow it, paste the extension's token once; ask again. | The first works at once. The second fails until you allow it, and the agent says that you have to allow it, not that something must be installed; after that the page opens in your Chrome, in the profile with the extension, without a question from Chrome. Another project stays `Chrome: off`. | `check-box.sh`, `check-node.sh` (with a stand-in for Chrome); `check-ui.sh` (the switch and its dialog in headless Chromium); one real run on the owner's machine, 2026-12-11. |

## 6. Tools that create a project

| Do this | Expect | Implementer's run |
|---|---|---|
| `minions project doctor`. | Says what this machine lacks (git, gh with a login, Docker, tmux, the GitHub key). | `check-project.sh`; `test/project/doctor.test.ts`. |
| `minions project new <name> --template python`, or New project in the UI. | Folder, both repositories, the image from the template, a running box, a first save: one command. | `check-project.sh`. |

## Review

The code that stands between machines, between a box and the host, and between a box and a public repository
(`src/node/peers.ts`, `src/node/lan.ts`, `src/node/server.ts`, `src/data/publish.ts`, `src/box/host-browser.ts`) was
read by a second reviewer who was asked to break its promises. It found fourteen ways, two of them serious: an
empty pairing code could pair a waiting machine, and a box could race the node into deleting files outside the
box through the host browser's request file. All fourteen are fixed, each with a test that fails without the fix:
`test/node/peers.test.ts`, `test/node/server.test.ts`, `test/boxes/lan.test.ts`, `test/boxes/publish.test.ts`,
`test/box/host-browser.test.ts`.

## Open

- Two real machines for section 1, and a temporary public repository on GitHub for section 4: both need the owner.
- The owner's review of a sample of masked session data, and of the default exclusions (plan, steps 0.5 and 1.3).
