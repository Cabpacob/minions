#!/usr/bin/env bash
# Live check of "other machines" (docs/design/boxes.md, stage 5): two nodes of the built CLI on this machine, each
# with its own data root. `desk` holds a project with a real box; `laptop` pairs with it by a typed code and works
# with the project through its own node. Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="node $ROOT/dist/cli.js"
TMP="$(mktemp -d)"
ID="$(node -e 'console.log(crypto.randomUUID())')"
NAME="minions-box-${ID:0:8}"
PORT=$((20000 + RANDOM % 20000))
DESK_UI=$PORT; LAPTOP_UI=$((PORT + 1)); DESK_LAN=$((PORT + 2))
DESK="$TMP/desk"; LAPTOP="$TMP/laptop"; REPO="$TMP/wiki"
FAILED=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
desk() { MINIONS_HOME="$DESK" $CLI "$@"; }
laptop() { MINIONS_HOME="$LAPTOP" $CLI "$@"; }
cleanup() {
  kill ${DESK_PID:-} ${LAPTOP_PID:-} ${PAIR_PID:-} 2>/dev/null
  docker rm -f "$NAME" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

(cd "$ROOT" && npm run build >/dev/null) || { echo "build failed"; exit 2; }
mkdir -p "$REPO" "$DESK/node" "$LAPTOP"
git -C "$REPO" init -q
echo "# check" > "$REPO/README.md"
git -C "$REPO" add README.md && git -C "$REPO" -c user.name=check -c user.email=check@example.invalid commit -q -m "first commit"
node -e '
  const [home, id, repo, port] = process.argv.slice(1);
  const fs = require("fs");
  fs.writeFileSync(home + "/registry.json", JSON.stringify({ version: 1, projects: { [id]: { gitCommonDir: repo + "/.git", repoPath: repo, visibility: "private" } } }));
  fs.writeFileSync(home + "/node/config.json", JSON.stringify({ lanPort: Number(port) }));
' "$DESK" "$ID" "$(cd "$REPO" && pwd -P)" "$DESK_LAN"
cd "$REPO"

desk node start --port "$DESK_UI" > "$TMP/desk.log" 2>&1 &
DESK_PID=$!
laptop node start --port "$LAPTOP_UI" > "$TMP/laptop.log" 2>&1 &
LAPTOP_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$DESK_UI/" && curl -s -o /dev/null "http://127.0.0.1:$LAPTOP_UI/" && break; sleep 0.2; done

# A signed-in call to the laptop's node, as its web UI makes them.
BASE="http://127.0.0.1:$LAPTOP_UI"
CODE="$(laptop ui --no-open --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).data.url.split("code=")[1]))')"
COOKIE="$(curl -s -D - -o /dev/null -H "Origin: $BASE" -H 'content-type: application/json' -d "{\"code\":\"$CODE\"}" "$BASE/api/login" | grep -i '^set-cookie:' | sed 's/^[^:]*: *//; s/;.*//' | tr -d '\r')"
api() { curl -s -X "$1" -H "Cookie: $COOKIE" -H "Origin: $BASE" -H 'content-type: application/json' ${3:+-d "$3"} "$BASE/api/$2"; }

check "a node does not listen for other machines until told to" "! ss -ltn | grep -q ':$DESK_LAN '"
check "the desk lets machines connect" "desk node lan on && ss -ltn | grep -q ':$DESK_LAN '"

# A stranger: a certificate the desk has never seen, and no certificate at all.
openssl req -x509 -newkey ed25519 -nodes -keyout "$TMP/stranger.key" -out "$TMP/stranger.pem" -subj /CN=stranger -days 1 2>/dev/null
status() { curl -sk -o /dev/null -w '%{http_code}' "$@"; }
check "a machine that is not paired gets no projects" "[ \$(status --cert $TMP/stranger.pem --key $TMP/stranger.key https://127.0.0.1:$DESK_LAN/api/projects) = 401 ]"
check "a caller without a certificate gets nothing" "[ \$(status https://127.0.0.1:$DESK_LAN/api/projects) = 401 ]"

laptop node pair "127.0.0.1:$DESK_LAN" > "$TMP/pair.out" 2> "$TMP/pair.err" &
PAIR_PID=$!
for _ in $(seq 1 50); do grep -q '^    ' "$TMP/pair.err" 2>/dev/null && break; sleep 0.2; done
TOKEN="$(grep '^    ' "$TMP/pair.err" | tr -d ' ')"
check "the laptop shows a code and the desk sees a machine waiting" "[ -n '$TOKEN' ] && desk node machines | grep -q 'Waiting for a code'"
check "a wrong code is refused" "! desk node accept AAAA-BBBB-CCCC-DDDD"
check "the laptop is not paired by a wrong code" "kill -0 $PAIR_PID && ! desk node machines | grep -q 'may use'"
check "the right code pairs the machines" "desk node accept '$TOKEN' && wait $PAIR_PID && grep -q 'Paired with' $TMP/pair.out"
check "the same code does not work twice" "! desk node accept '$TOKEN'"
PEER="$(laptop node machines --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).data.machines[0].fingerprint))')"
MACHINE="$(laptop node machines --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).data.machines[0].name))')"

check "the laptop shows a project of the desk" "laptop project add wiki --machine '$MACHINE' && api GET projects | grep -q '\"peer\":\"$PEER\"'"
check "the laptop starts the desk's box through its own node" "api POST peers/$PEER/projects/$ID/box/up '{}' | grep -q '\"started\":true' && docker container inspect $NAME"
check "the laptop creates an agent in it" "api POST peers/$PEER/projects/$ID/agents '{}' | grep -q '\"name\":\"agent-1\"'"

# Opens the terminal of agent-1 through the laptop's node and succeeds once a screenful of terminal output arrives.
term() {
  node - "$ROOT" "$LAPTOP_UI" "$COOKIE" "$BASE" "$ID" "$1" <<'JS'
const [root, port, cookie, origin, id, peer] = process.argv.slice(2);
const WebSocket = require(root + '/node_modules/ws');
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/term?peer=${peer}&project=${id}&agent=agent-1&cols=100&rows=30`, { headers: { cookie, origin } });
let seen = '';
const done = (code) => { try { ws.terminate(); } catch {} process.exit(code); };
ws.on('message', (m) => { seen += m.toString('latin1'); if (seen.length > 500 && seen.includes('\x1b[')) done(0); });
ws.on('error', () => done(3));
ws.on('close', () => done(4));
setTimeout(() => done(5), 25000);
JS
}
check "a terminal of the desk's agent opens through the laptop's node" "term $PEER"
check "the paired laptop cannot manage the desk's node" "[ \$(status --cert $LAPTOP/node/identity/cert.pem --key $LAPTOP/node/identity/key.pem https://127.0.0.1:$DESK_LAN/api/machines) = 404 ]"

check "the desk forgets the laptop" "desk node unpair '$MACHINE'"
check "a forgotten machine gets no projects and no terminal" "api GET machines/$PEER/projects | grep -q AUTH_REQUIRED && ! term $PEER"
check "the laptop says why the project is gone" "api GET projects | grep -q 'no longer accepts this machine'"
check "the desk stops listening when told to" "desk node lan off && ! ss -ltn | grep -q ':$DESK_LAN '"

exit $FAILED
