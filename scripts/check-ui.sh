#!/usr/bin/env bash
# Live check of the web UI (docs/design/boxes.md, stages 4 to 6) in headless Chromium: two nodes of the built CLI
# on this machine, one with a project and a real box; scripts/check-ui.mjs clicks through their pages.
# Needs Playwright with Chromium, which the repository does not depend on:
#
#   PLAYWRIGHT_DIR=<a folder with node_modules/playwright> scripts/check-ui.sh
#
# (in such a folder: `npm install playwright && npx playwright install chromium`). With PLAYWRIGHT_CHANNEL=chrome
# the Chrome installed on this machine is used in place of that Chromium, with a profile of its own.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="node $ROOT/dist/cli.js"
export PLAYWRIGHT_DIR="${PLAYWRIGHT_DIR:-$ROOT}"
[ -d "$PLAYWRIGHT_DIR/node_modules/playwright" ] || { echo "Playwright is not in $PLAYWRIGHT_DIR/node_modules; see the head of this script."; exit 2; }
TMP="$(mktemp -d)"
ID="$(node -e 'console.log(crypto.randomUUID())')"
NAME="minions-box-${ID:0:8}"
PORT=$((20000 + RANDOM % 20000))
DESK_UI=$PORT; LAPTOP_UI=$((PORT + 1)); export DESK_LAN=$((PORT + 2))
DESK="$TMP/desk"; LAPTOP="$TMP/laptop"; export PROJECT=wiki; REPO="$TMP/$PROJECT"

desk() { MINIONS_HOME="$DESK" $CLI "$@"; }
laptop() { MINIONS_HOME="$LAPTOP" $CLI "$@"; }
link() { "$@" ui --no-open --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).data.url))'; }
cleanup() {
  kill ${DESK_PID:-} ${LAPTOP_PID:-} 2>/dev/null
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
  fs.writeFileSync(home + "/node/config.json", JSON.stringify({ lan: true, lanPort: Number(port) }));
' "$DESK" "$ID" "$(cd "$REPO" && pwd -P)" "$DESK_LAN"
cd "$REPO"
desk box up >/dev/null || { echo "the box did not start"; exit 2; }

desk node start --port "$DESK_UI" > "$TMP/desk.log" 2>&1 &
DESK_PID=$!
laptop node start --port "$LAPTOP_UI" > "$TMP/laptop.log" 2>&1 &
LAPTOP_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$DESK_UI/" && curl -s -o /dev/null "http://127.0.0.1:$LAPTOP_UI/" && break; sleep 0.2; done

BOX="$NAME" DESK_URL="$(link desk)" DESK_URL_2="$(link desk)" LAPTOP_URL="$(link laptop)" node "$ROOT/scripts/check-ui.mjs"
