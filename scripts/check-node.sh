#!/usr/bin/env bash
# Live check of the node (docs/design/boxes.md, stage 4): the built CLI serves the web UI and its API for a
# temporary project with a real box, and the script checks the sign-in, the guards against other sites, the API,
# a terminal over WebSocket and the way from a box to the owner's Chrome (up to a stand-in for Chrome itself).
# Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="node $ROOT/dist/cli.js"
TMP="$(mktemp -d)"
ID="$(node -e 'console.log(crypto.randomUUID())')"
NAME="minions-box-${ID:0:8}"
PORT=$((20000 + RANDOM % 20000))
BASE="http://127.0.0.1:$PORT"
export MINIONS_HOME="$TMP/home"
REPO="$TMP/repo"
FAILED=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
cleanup() {
  [ -n "${NODE_PID:-}" ] && kill "$NODE_PID" 2>/dev/null
  docker rm -f "$NAME" "${NAME2:-none}" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

(cd "$ROOT" && npm run build >/dev/null) || { echo "build failed"; exit 2; }
mkdir -p "$REPO" "$MINIONS_HOME"
git -C "$REPO" init -q
echo "# check" > "$REPO/README.md"
git -C "$REPO" add README.md && git -C "$REPO" -c user.name=check -c user.email=check@example.invalid commit -q -m "first commit"
ID2="$(node -e 'console.log(crypto.randomUUID())')"
NAME2="minions-box-${ID2:0:8}"
REPO2="$TMP/second"
git init -q "$REPO2" && git -C "$REPO2" -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m "first commit"
node -e '
  const [home, id, repo, id2, repo2] = process.argv.slice(1);
  const entry = (r) => ({ gitCommonDir: r + "/.git", repoPath: r, visibility: "private" });
  require("fs").writeFileSync(home + "/registry.json", JSON.stringify({ version: 1, projects: { [id]: entry(repo), [id2]: entry(repo2) } }));
' "$MINIONS_HOME" "$ID" "$(cd "$REPO" && pwd -P)" "$ID2" "$(cd "$REPO2" && pwd -P)"
cd "$REPO"

# A stand-in for Chrome that only writes down what it is asked to open: the node of this check never opens a
# page in the real one.
mkdir -p "$TMP/fake"
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "%s/fake/chrome-args"\n' "$TMP" > "$TMP/fake/google-chrome" && chmod +x "$TMP/fake/google-chrome"
PATH="$TMP/fake:$PATH" $CLI node start --port "$PORT" > "$TMP/node.log" 2>&1 &
NODE_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "$BASE/" && break; sleep 0.2; done

code() { $CLI ui --no-open --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).data.url.split("code=")[1]))'; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
check "the node listens on 127.0.0.1 only" "ss -ltn | grep -q '127.0.0.1:$PORT' && ! ss -ltn | grep ':$PORT ' | grep -qv '127.0.0.1:$PORT'"
check "the page is served" "curl -s $BASE/ | grep -q '<title>minions</title>'"
check "the API refuses a browser that is not signed in" "[ \$(status $BASE/api/projects) = 401 ]"
check "a foreign Host is refused" "[ \$(status -H 'Host: evil.example' $BASE/api/projects) = 403 ]"

CODE="$(code)"
COOKIE="$(curl -s -D - -o /dev/null -H "Origin: $BASE" -H 'content-type: application/json' -d "{\"code\":\"$CODE\"}" "$BASE/api/login" | grep -i '^set-cookie:' | sed 's/^[^:]*: *//; s/;.*//')"
check "a one-time code signs the browser in" "[ -n \"$COOKIE\" ] && [ \$(status -H \"Cookie: $COOKIE\" $BASE/api/projects) = 200 ]"
check "the same code does not work twice" "[ \$(status -H \"Origin: $BASE\" -H 'content-type: application/json' -d '{\"code\":\"$CODE\"}' $BASE/api/login) = 401 ]"
check "a change from another origin is refused" "[ \$(status -X POST -H \"Cookie: $COOKIE\" -H 'Origin: http://evil.example' $BASE/api/projects/$ID/box/up) = 401 ]"

post() { curl -s -X POST -H "Cookie: $COOKIE" -H "Origin: $BASE" -H 'content-type: application/json' -d "${2:-{\}}" "$BASE/api/$1"; }
check "the API starts the box" "post projects/$ID/box/up | grep -q '\"started\":true' && docker container inspect $NAME"
check "the project is listed with its running box" "curl -s -H \"Cookie: $COOKIE\" $BASE/api/projects | grep -q '\"box\":\"running\"'"
check "the API creates an internal agent" "post projects/$ID/agents | grep -q '\"name\":\"agent-1\"'"

# Opens the terminal of agent-1 and succeeds once a screenful of terminal output arrives.
term() {
  node - "$ROOT" "$PORT" "$1" "$2" "$ID" <<'JS'
const [root, port, cookie, origin, id] = process.argv.slice(2);
const WebSocket = require(root + '/node_modules/ws');
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/term?project=${id}&agent=agent-1&cols=100&rows=30`, { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
let seen = '';
const done = (code) => { try { ws.terminate(); } catch {} process.exit(code); };
ws.on('message', (m) => { seen += m.toString('latin1'); if (seen.length > 500 && seen.includes('\x1b[')) done(0); });
ws.on('error', () => done(3));
ws.on('close', () => done(4));
setTimeout(() => done(5), 25000);
JS
}
check "a terminal over WebSocket shows the agent's screen" "term \"$COOKIE\" \"$BASE\""
check "a terminal is refused without the session" "! term '' \"$BASE\""
check "a terminal is refused from another origin" "! term \"$COOKIE\" http://evil.example"
check "a second project of the node gets a box of its own" "post projects/$ID2/box/up | grep -q '\"started\":true' && docker container inspect $NAME2 && docker container inspect $NAME"
check "the list shows both projects" "[ \$(curl -s -H \"Cookie: $COOKIE\" $BASE/api/projects | grep -o '\"box\":\"running\"' | wc -l) = 2 ]"
# The owner's Chrome for the agents of a box (docs/design/boxes.md, "Host browser"). An agent asks for it through
# the box's own MCP server; what happens next depends on the owner alone.
BOX="$MINIONS_HOME/projects/$ID/box"
cp "$ROOT/scripts/mcp-call.mjs" "$BOX/internal/tmp/mcp-call.mjs"
TOLD="$BOX/internal/tmp/minions-host-browser.status"
list() { curl -s -H "Cookie: $COOKIE" "$BASE/api/projects"; }
# The call itself waits for the extension for half a minute; the check does not.
ask() { rm -f "$TMP/fake/chrome-args" "$TOLD"; (timeout 20 docker exec "$NAME" node /tmp/mcp-call.mjs host-browser about:blank >/dev/null 2>&1 &); for _ in $(seq 1 50); do [ -f "$TOLD" ] && break; sleep 0.2; done; }
check "the list says the owner has not allowed Chrome for the project" "list | grep -q '\"hostBrowser\":false'"
ask
check "an agent that asks for the owner's Chrome meanwhile is told how the owner allows it" "grep -q ' off: .*minions box browser on' $TOLD && [ ! -e $TMP/fake/chrome-args ]"
check "the owner allows it and saves the extension's token" "post chrome/$ID '{\"on\":true}' | grep -q '\"ok\":true' && post chrome '{\"token\":\"check-token-12345678\"}' | grep -q '\"token\":true' && list | grep -q '\"hostBrowser\":true' && [ \"\$(stat -c %a $MINIONS_HOME/host-browser-token)\" = 600 ]"
sleep 3
ask
if ls "$HOME"/.config/google-chrome/*/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm >/dev/null 2>&1; then
  for _ in $(seq 1 50); do [ -f "$TMP/fake/chrome-args" ] && break; sleep 0.2; done
  PAGE="$(tail -1 "$TMP/fake/chrome-args" 2>/dev/null)"
  RELAY="$(node -e 'try { const u = new URL(process.argv[1]); console.log(u.searchParams.get("mcpRelayUrl")); } catch { console.log(""); }' "$PAGE")"
  check "then the node opens the extension's connect page in the profile that has it" "grep -q '^--profile-directory=' $TMP/fake/chrome-args && echo '$PAGE' | grep -q '^chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html?'"
  check "with the token from the host in place of the box's placeholder" "node -e 'process.exit(new URL(process.argv[1]).searchParams.get(\"token\") === \"check-token-12345678\" ? 0 : 1)' '$PAGE'"
  check "and a port of this machine that reaches the relay inside the box" "echo '$RELAY' | grep -Eq '^ws://(127\.0\.0\.1|localhost|\[::1\]):[0-9]+/extension/' && node -e 'const W = require(process.argv[1] + \"/node_modules/ws\"); const w = new W(process.argv[2]); w.on(\"open\", () => { w.terminate(); process.exit(0); }); w.on(\"error\", () => process.exit(1)); setTimeout(() => process.exit(2), 8000);' '$ROOT' '$RELAY'"
  check "the agent is told that the page was opened" "grep -q ' opened: ' $TOLD"
else
  check "on a machine whose Chrome has no Playwright extension the agent is told that" "grep -q ' no extension: ' $TOLD && [ ! -e $TMP/fake/chrome-args ]"
fi
check "the token is nowhere in the box" "! grep -rqs 'check-token-12345678' $BOX"
check "the owner takes the permission back" "post chrome/$ID '{\"on\":false}' | grep -q '\"ok\":true' && list | grep -q '\"hostBrowser\":false'"
rm -f "$BOX/internal/tmp/mcp-call.mjs"
check "the API stops the box" "post projects/$ID/box/down | grep -q '\"stopped\":true' && ! docker container inspect $NAME"

exit $FAILED
