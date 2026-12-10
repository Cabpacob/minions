#!/usr/bin/env bash
# Live check of the node (docs/design/boxes.md, stage 4): the built CLI serves the web UI and its API for a
# temporary project with a real box, and the script checks the sign-in, the guards against other sites, the API
# and a terminal over WebSocket. Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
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

$CLI node start --port "$PORT" > "$TMP/node.log" 2>&1 &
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
check "the API stops the box" "post projects/$ID/box/down | grep -q '\"stopped\":true' && ! docker container inspect $NAME"

exit $FAILED
