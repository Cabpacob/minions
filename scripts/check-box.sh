#!/usr/bin/env bash
# Live check of the box (docs/design/boxes.md, steps 0.1 and 2.1-2.3): `minions box up` on a temporary project
# builds the image, starts the container and clones the project into it; the script then checks that the
# container is locked down, that everything it writes lands in box/internal, that agents start Claude Code in
# tmux and come back after a new container, that a message reaches an agent's terminal and its answer is read
# from its dialog (step 2.16), that the external agent is told its guide, that the project's .minions/Dockerfile
# is built on top and that its .minions/box.json is applied.
# Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
#
#   scripts/check-box.sh            run the checks and remove the container
#   scripts/check-box.sh --keep     leave the container and its box for a manual check; the last lines say
#                                   how to attach and how to remove it
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEEP=0; [ "${1:-}" = "--keep" ] && KEEP=1
CLI="node $ROOT/dist/cli.js"
TMP="$(mktemp -d)"
ID="$(node -e 'console.log(crypto.randomUUID())')"
NAME="minions-box-${ID:0:8}"
export MINIONS_HOME="$TMP/home"
BOX="$MINIONS_HOME/projects/$ID/box"
REPO="$TMP/repo"
FAILED=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
in_box() { docker exec "$NAME" "$@"; }
cleanup() {
  tmux -L "minions-ext-${ID:0:8}" kill-server >/dev/null 2>&1
  if [ "$KEEP" = 1 ]; then
    echo "kept: container $NAME, box $BOX"
    echo "  attach:  docker exec -it $NAME tmux -L agents attach -t =agent-1"
    echo "  remove:  docker rm -f $NAME && rm -rf $TMP"
  else
    docker rm -f "$NAME" >/dev/null 2>&1
    rm -rf "$TMP"
  fi
}
trap cleanup EXIT

(cd "$ROOT" && npm run build >/dev/null) || { echo "build failed"; exit 2; }
mkdir -p "$REPO" "$MINIONS_HOME"
git -C "$REPO" init -q
echo "# check" > "$REPO/README.md"
git -C "$REPO" add README.md && git -C "$REPO" -c user.name=check -c user.email=check@example.invalid commit -q -m "first commit"
node -e '
  const [home, id, repo] = process.argv.slice(1);
  require("fs").writeFileSync(home + "/registry.json", JSON.stringify({ version: 1, projects: { [id]: { gitCommonDir: repo + "/.git", repoPath: repo, visibility: "private" } } }));
' "$MINIONS_HOME" "$ID" "$(cd "$REPO" && pwd -P)"
cd "$REPO"

check "box up builds the image and starts the container" "$CLI box up"
check "box status says running" "$CLI box status | grep -q ': running on minions-box:'"
check "a second box up changes nothing" "$CLI box up | grep -q 'already running'"
check "the project is cloned into the box" "in_box git -C /workspace/repo log --oneline | grep -q 'first commit'"

for tool in "claude --version" "tmux -V" "git --version" "backlog --version" "minions --version" "playwright-mcp --version"; do
  check "inside: $tool" "in_box $tool"
done
# Every box comes with two browsers for its agents and says so to them; the owner's Chrome is checked with a node (check-node.sh).
cp "$ROOT/scripts/mcp-call.mjs" "$BOX/internal/tmp/mcp-call.mjs"
check "the box has a browser of its own and the owner's Chrome as MCP servers" "[ \"\$(in_box node -p 'Object.keys(require(\"/etc/minions/mcp.json\").mcpServers).join()')\" = 'browser,host-browser' ]"
check "its own browser opens a page" "in_box node /tmp/mcp-call.mjs browser 'data:text/html,<title>check</title>hello' | grep -q '^browser: opened'"
check "every agent is told about both, in instructions it cannot change" "in_box grep -q 'host-browser' /etc/claude-code/CLAUDE.md && ! in_box sh -c 'echo x >> /etc/claude-code/CLAUDE.md'"
rm -f "$BOX/internal/tmp/mcp-call.mjs"
check "the user is agent with home /home/agent" "[ \"\$(in_box sh -c 'whoami; echo \$HOME' | tr '\n' ' ')\" = 'agent /home/agent ' ]"

inspect() { docker inspect -f "$1" "$NAME"; }
check "root filesystem is read-only" "[ \"\$(inspect '{{.HostConfig.ReadonlyRootfs}}')\" = true ]"
check "not privileged, all capabilities dropped" "[ \"\$(inspect '{{.HostConfig.Privileged}} {{.HostConfig.CapDrop}}')\" = 'false [ALL]' ]"
check "no-new-privileges is set" "inspect '{{.HostConfig.SecurityOpt}}' | grep -q no-new-privileges"
check "no Docker socket, no host network or pid namespace" "! inspect '{{range .Mounts}}{{.Source}} {{end}}' | grep -q docker.sock && [ \"\$(inspect '{{.HostConfig.NetworkMode}}')\" != host ] && [ \"\$(inspect '{{.HostConfig.PidMode}}')\" != host ]"
check "every mount comes from the box" "[ -z \"\$(inspect '{{range .Mounts}}{{println .Source}}{{end}}' | grep -v \"^$BOX/\" | grep -v '^\$')\" ]"

for path in /etc/x /usr/local/x /opt/x /var/tmp/x /root/x /x; do
  check "a write to $path fails" "! in_box touch $path"
done
check "writes inside the mounts work" "in_box sh -c 'echo a > /home/agent/a && echo b > /workspace/b && echo c > /tmp/c'"
check "the host sees them in box/internal, owned by this user" "[ \"\$(stat -c %u $BOX/internal/home/a $BOX/internal/workspace/b $BOX/internal/tmp/c | sort -u)\" = \"\$(id -u)\" ]"

# Agents: Claude Code in tmux sessions of their own (the first screen asks to pick a theme and to log in).
check "agent new starts agent-1" "$CLI agent new | grep -q '^agent-1: started'"
check "a named agent starts next to it" "$CLI agent new docs && [ \"\$($CLI agent list | grep -c running)\" = 2 ]"
sleep 8
check "agent-1 runs Claude Code in the project clone" "in_box tmux -L agents has-session -t =agent-1 && [ \"\$(in_box tmux -L agents display -p -t '=agent-1:' '#{pane_current_path}')\" = /workspace/repo ]"
check "its screen is drawn" "[ \$(in_box tmux -L agents capture-pane -p -t '=agent-1:' | tr -d '[:space:]' | wc -c) -gt 40 ]"
check "agent stop ends only that session" "$CLI agent stop docs && $CLI agent list | grep -q '^docs  stopped' && $CLI agent list | grep -q '^agent-1  running'"

# A message for an internal agent (step 2.16) is typed into its terminal, and its answer is read from its dialog.
# Claude Code answers only after the owner's login, so a stand-in takes the agent's place in its tmux session
# (scripts/agent-stand-in.mjs): it takes a paste as Claude Code does, logs what its terminal got and writes the
# dialog entries of a turn.
check "agent send refuses while the box has no Claude login" "! $CLI agent send agent-1 hello 2>$TMP/refused && grep -q 'no Claude login' $TMP/refused"
mkdir -p "$BOX/internal/home/.claude"
printf '{"claudeAiOauth":{"accessToken":"%s"}}\n' "check-login-value-7731" > "$BOX/internal/home/.claude/.credentials.json"
cp "$ROOT/scripts/agent-stand-in.mjs" "$BOX/internal/tmp/talk.mjs"
LOG="$BOX/internal/tmp/talk.log"
check "a third agent is made for the messages" "$CLI agent new talk | grep -q '^talk: started'"
TALK="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).agents.talk.session)' "$BOX/agents.json")"
in_box tmux -L agents kill-session -t =talk
in_box tmux -L agents new-session -d -s talk -x 200 -y 50 node /tmp/talk.mjs "/home/agent/.claude/projects/-workspace-repo/$TALK.jsonl"
SENT="$(MINIONS_EXTERNAL_AGENT=1 $CLI agent send talk 'Merge host/main into main.
Then say so; a semicolon | a pipe && more stay text.' 2>&1)"
check "agent send waits for the new session and says that the agent took the message" "echo \"\$SENT\" | grep -q '^talk: took the message'"
check "the message came as one paste with its line end, then the key that sends it" "[ \"\$(wc -l < $LOG)\" = 2 ] && sed -n 1p $LOG | grep -q '<nl><nl>Merge host/main into main\\.<nl>Then say so; a semicolon | a pipe && more stay text\\.\$' && [ \"\$(sed -n 2p $LOG)\" = 'KEY enter' ]"
check "the agent reads first that the external agent writes" "sed -n 1p $LOG | grep -q \"^PASTE \\[Message from the project's external agent\""
READ="$($CLI agent read talk 2>&1)"
check "agent read gives the message, the answer and the end of the turn from the agent's dialog" "echo \"\$READ\" | grep -q '^talk: its turn is over' && echo \"\$READ\" | grep -q '^Merge host/main into main\\.\$' && echo \"\$READ\" | grep -q '^Merged\\. The login is '"
check "a secret of the box is masked in what agent read gives" "echo \"\$READ\" | grep -q 'The login is \\[REDACTED' && ! echo \"\$READ\" | grep -q check-login-value"
check "agent read --screen adds the terminal" "$CLI agent read talk --screen | grep -q '^Its terminal now:'"
check "the owner's own message carries no such line, and a control character in it is no key" "$CLI agent send talk \"\$(printf 'plain\\033[201~ words')\" | grep -q 'took the message' && [ \"\$(sed -n 3p $LOG)\" = 'PASTE plain[201~ words' ] && [ \"\$(sed -n 4p $LOG)\" = 'KEY enter' ] && [ \"\$(wc -l < $LOG)\" = 4 ]"
check "agent remove takes the third agent off again" "$CLI agent remove talk | grep -q 'removed' && ! $CLI agent list | grep -q '^talk'"
rm -f "$BOX/internal/home/.claude/.credentials.json" "$BOX/internal/home/.claude/projects/-workspace-repo/$TALK.jsonl" "$BOX/internal/tmp/talk.mjs" "$LOG"

# The external agent: one Claude Code session on this machine, in the checkout.
check "agent external starts the external agent" "$CLI agent external --no-attach | grep -q 'external: started'"
check "a second start finds it running" "$CLI agent external --no-attach | grep -q 'already running' && tmux -L minions-ext-${ID:0:8} has-session -t =external"
check "its settings keep it sandboxed, without git push" "grep -q '\"failIfUnavailable\": true' $MINIONS_HOME/projects/$ID/external-settings.json && grep -q 'Bash(git push \\*)' $MINIONS_HOME/projects/$ID/external-settings.json"
# It is told what its commands do and what to do in which situation (step 2.16), and its own minions is its way
# out of the sandbox.
EXT="$MINIONS_HOME/projects/$ID"
check "it is started with its guide, which names its commands by the path of its own minions" "ps ww -o args= -p \"\$(tmux -L minions-ext-${ID:0:8} display -p -t '=external:' '#{pane_pid}')\" | grep -q -- '--append-system-prompt # You are the external agent of a minions project' && grep -q \"$EXT/bin/minions box push\" $EXT/external-guide.md"
check "agent guide prints that guide" "[ \"\$($CLI agent guide)\" = \"\$(cat $EXT/external-guide.md)\" ]"
check "it may message the internal agents and read their answers" "grep -q 'bin/minions agent send \\*\"' $EXT/external-settings.json && grep -q 'bin/minions agent read \\*\"' $EXT/external-settings.json"
check "its minions runs minions" "$EXT/bin/minions agent list | grep -q '^external  running'"
check "agent external --stop ends it" "$CLI agent external --stop | grep -q 'external: stopped' && ! tmux -L minions-ext-${ID:0:8} has-session -t =external"
# Inside the sandbox the data root is hidden; here the settings file is moved away to stand for that.
mv "$EXT/external-settings.json" "$EXT/external-settings.json.hidden"
check "its minions says how to type a call that ran inside the sandbox" "! $EXT/bin/minions box status 2>$TMP/hint && grep -q 'ran inside your sandbox' $TMP/hint && grep -q 'agent guide' $TMP/hint"
mv "$EXT/external-settings.json.hidden" "$EXT/external-settings.json"

# Docker itself adds /usr/sbin/docker-init for --init; nothing else may differ from the image.
check "nothing was written outside the mounts (docker diff is empty)" "[ -z \"\$(docker diff $NAME | grep -vxE 'C /usr|C /usr/sbin|A /usr/sbin/docker-init')\" ]"

# The project's own image: .minions/Dockerfile on top of the box image.
BOX_IMAGE="$(inspect '{{.Config.Image}}')"
layers() { docker image inspect -f '{{join .RootFS.Layers " "}}' "$1"; }
mkdir -p "$REPO/.minions"
printf 'FROM minions-box\nRUN echo project > /opt/project-marker\nENV CLAUDE_CONFIG_DIR=/workspace/claude\n' > "$REPO/.minions/Dockerfile"
check "box up builds the project Dockerfile and replaces the container" "$CLI box up | grep -q ': started on minions-box-${ID:0:8}:'"
check "the project's layer is in the container" "[ \"\$(in_box cat /opt/project-marker)\" = project ]"
check "the project's image stands on this build's box image" "[ \"\$(inspect '{{.Config.Image}}')\" != \"$BOX_IMAGE\" ] && case \"\$(layers \"\$(inspect '{{.Config.Image}}')\")\" in \"\$(layers $BOX_IMAGE) \"*) true ;; *) false ;; esac"
check "files in the box survived the new container" "[ \"\$(in_box cat /home/agent/a /workspace/b)\" = \"\$(printf 'a\nb')\" ]"
check "the agents are listed as stopped after the new container" "[ \"\$($CLI agent list | grep -v ^external | grep -c stopped)\" = 2 ]"
check "agent start brings agent-1 back" "$CLI agent start agent-1 | grep -q 'agent-1: started' && in_box tmux -L agents has-session -t =agent-1"
# The image moved Claude Code's folder (CLAUDE_CONFIG_DIR): a dialog and the login are looked for there.
SESSION="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).agents.docs.session)' "$BOX/agents.json")"
mkdir -p "$BOX/internal/workspace/claude/projects/-workspace-repo"
echo '{}' > "$BOX/internal/workspace/claude/projects/-workspace-repo/$SESSION.jsonl"
check "an agent's dialog is found in the folder the image names" "$CLI agent start docs | grep -q 'docs: started, dialog continued'"
printf '{"claudeAiOauth":{"accessToken":"%s"}}\n' "moved-login-value-4821" > "$BOX/internal/workspace/claude/.credentials.json"
printf '{"cwd":"/workspace","tool_response":{"stdout":"it is moved-login-value-4821","stderr":""}}' > "$BOX/internal/tmp/hook-moved.json"
MOVED="$(in_box sh -c 'minions data mask-output < /tmp/hook-moved.json' 2>&1)"
check "the output hook masks the Claude login kept there" "echo '$MOVED' | grep -q REDACTED && ! echo '$MOVED' | grep -q moved-login-value"
rm "$BOX/internal/workspace/claude/.credentials.json"

# The project's own settings: .minions/box.json (limits, a port on this machine's loopback, one more path for the clone).
PORT="$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')"
LAN_IP="$(hostname -I | awk '{print $1}')"
printf '{ "repo": "/proj", "ports": [%s], "memory": "3g", "cpus": 2, "shm": "256m" }\n' "$PORT" > "$REPO/.minions/box.json"
check "box up applies .minions/box.json in a new container" "$CLI box up | grep -q ': started on minions-box-${ID:0:8}:'"
check "a second box up changes nothing" "$CLI box up | grep -q 'already running'"
check "the clone is also at the path the project names" "[ \"\$(in_box git -C /proj rev-parse HEAD)\" = \"\$(in_box git -C /workspace/repo rev-parse HEAD)\" ] && in_box sh -c 'echo x > /proj/alias.t' && [ -f $BOX/internal/workspace/repo/alias.t ] && rm $BOX/internal/workspace/repo/alias.t"
check "a new agent starts at that path" "$CLI agent new alias | grep -q '^alias: started' && [ \"\$(in_box tmux -L agents display -p -t '=alias:' '#{pane_current_path}')\" = /proj ]"
check "the limits are the project's" "[ \"\$(inspect '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.ShmSize}}')\" = '3221225472 2000000000 268435456' ]"
docker exec -d "$NAME" node -e "require('http').createServer((q, s) => s.end('from the box')).listen($PORT, '0.0.0.0')"
sleep 1
check "the port answers on this machine's loopback" "[ \"\$(curl -s --max-time 5 http://127.0.0.1:$PORT/)\" = 'from the box' ]"
check "and on no other address of this machine" "[ -n \"$LAN_IP\" ] && ! curl -s --max-time 3 http://$LAN_IP:$PORT/ && [ \"\$(inspect '{{range \$p, \$b := .HostConfig.PortBindings}}{{range \$b}}{{.HostIp}} {{end}}{{end}}')\" = '127.0.0.1 ' ]"
check "the container is as locked down as before" "[ \"\$(inspect '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}} {{.HostConfig.CapDrop}}')\" = 'true false [ALL]' ] && [ -z \"\$(inspect '{{range .Mounts}}{{println .Source}}{{end}}' | grep -v \"^$BOX/\" | grep -v '^\$')\" ]"
cp "$REPO/.minions/box.json" "$TMP/box.json"
printf '{ "repo": "/etc" }\n' > "$REPO/.minions/box.json"
check "a path of the system is refused, and the container stays" "! $CLI box up && [ \"\$(inspect '{{.State.Running}}')\" = true ]"
cp "$TMP/box.json" "$REPO/.minions/box.json"

# The box's git hook: a commit that holds a secret value named by a secret file of the box is refused.
in_box sh -c 'cd /workspace/repo && echo "API_TOKEN=fake-secret-value-123456" > .env && echo "t = \"fake-secret-value-123456\"" > leak.txt && git add leak.txt'
check "a commit with a secret value is refused inside the box" "! in_box git -C /workspace/repo commit -q -m leak"
# Claude Code settings that no agent can override: no git push, secrets masked in tool output.
in_box sh -c 'printf "%s" "{\"cwd\":\"/workspace/repo\",\"tool_response\":{\"stdout\":\"the value is fake-secret-value-123456\"}}" > /tmp/hook-in.json'
check "the output hook masks a secret that a tool printed" "in_box sh -c 'minions data mask-output < /tmp/hook-in.json' | grep -q REDACTED"
check "the managed settings deny git push" "in_box grep -q 'Bash(git push' /etc/claude-code/managed-settings.json"
in_box sh -c 'cd /workspace/repo && git reset -q leak.txt && rm leak.txt .env'

# Commits made inside the box reach the data repository (kept local here: no GitHub in this check) and come back.
BRANCH="$(git -C "$REPO" symbolic-ref --short HEAD)"
DATA="$MINIONS_HOME/projects/$ID/data.git"
in_box sh -c 'cd /workspace/repo && echo work > from-box.txt && git add . && git commit -q -m "from the box" && echo draft > draft.txt'
check "data sync saves the box repository's new commit" "$CLI data sync --no-push | grep -q '1 with new commits saved'"
check "the data repository has it as a code ref" "[ \"\$(git --git-dir $DATA rev-parse refs/heads/code/workspace/repo/$BRANCH)\" = \"\$(in_box git -C /workspace/repo rev-parse HEAD)\" ]"
check "box pull brings the box commit into the checkout as box/<branch>" "$CLI box pull | grep -q box/$BRANCH && [ \"\$(git -C $REPO log -1 --format=%s box/$BRANCH)\" = 'from the box' ]"
echo host > "$REPO/host.txt" && git -C "$REPO" add host.txt && git -C "$REPO" -c user.name=check -c user.email=check@example.invalid commit -q -m "from the host"
check "box push sends a checkout commit into the box as host/<branch>" "$CLI box push | grep -q host/$BRANCH && [ \"\$(in_box git -C /workspace/repo log -1 --format=%s host/$BRANCH)\" = 'from the host' ]"

# The project's image follows every file of .minions/, not the Dockerfile alone.
echo one > "$REPO/.minions/extra.txt"
echo 'COPY extra.txt /opt/extra.txt' >> "$REPO/.minions/Dockerfile"
check "box up builds a file of the image folder into the image" "$CLI box up && [ \"\$(in_box cat /opt/extra.txt)\" = one ]"
echo two > "$REPO/.minions/extra.txt"
check "a change to that file alone builds the image again" "$CLI box up | grep -q ': started on' && [ \"\$(in_box cat /opt/extra.txt)\" = two ]"

if [ "$KEEP" = 0 ]; then
  check "box down removes the container" "$CLI box down && ! docker container inspect $NAME"
  check "the box directory stays" "[ -f $BOX/internal/home/a ]"
  mv "$BOX" "$BOX.old"
  check "data restore rebuilds the box" "$CLI data restore | grep -q 'Repositories rebuilt with their commits: internal/workspace/repo'"
  check "the repository is back with the commit and the uncommitted file" "git -C $BOX/internal/workspace/repo log --oneline | grep -q 'from the box' && [ \"\$(cat $BOX/internal/workspace/repo/draft.txt)\" = draft ]"
fi

exit $FAILED
