#!/usr/bin/env bash
# Live check of copying, files and agent controls in the web client (docs/design/web-client.md) in headless
# Chromium: a node of the built CLI on this machine with a project and a real box. Needs Playwright with Chromium,
# which the repository does not depend on (see scripts/check-ui.sh):
#
#   PLAYWRIGHT_DIR=<a folder with node_modules/playwright> scripts/check-web-client.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="node $ROOT/dist/cli.js"
export PLAYWRIGHT_DIR="${PLAYWRIGHT_DIR:-$ROOT}"
[ -d "$PLAYWRIGHT_DIR/node_modules/playwright" ] || { echo "Playwright is not in $PLAYWRIGHT_DIR/node_modules; see the head of scripts/check-ui.sh."; exit 2; }
TMP="$(mktemp -d)"
export ID="$(node -e 'console.log(crypto.randomUUID())')"
export BOX="minions-box-${ID:0:8}"
PORT=$((20000 + RANDOM % 20000))
export NODE_HOME="$TMP/node-home"; REPO="$TMP/wiki"

here() { MINIONS_HOME="$NODE_HOME" $CLI "$@"; }
cleanup() {
  kill ${NODE_PID:-} 2>/dev/null
  docker rm -f "$BOX" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

(cd "$ROOT" && npm run build >/dev/null) || { echo "build failed"; exit 2; }
mkdir -p "$REPO" "$NODE_HOME/node"
git -C "$REPO" init -q
echo "# check" > "$REPO/README.md"
git -C "$REPO" add README.md && git -C "$REPO" -c user.name=check -c user.email=check@example.invalid commit -q -m "first commit"
node -e '
  const [home, id, repo] = process.argv.slice(1);
  require("fs").writeFileSync(home + "/registry.json", JSON.stringify({ version: 1, projects: { [id]: { gitCommonDir: repo + "/.git", repoPath: repo, visibility: "private" } } }));
' "$NODE_HOME" "$ID" "$(cd "$REPO" && pwd -P)"
cd "$REPO"
here box up >/dev/null || { echo "the box did not start"; exit 2; }

here node start --port "$PORT" > "$TMP/node.log" 2>&1 &
NODE_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.2; done

URL="$(here ui --no-open --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).data.url))')" \
  node "$ROOT/scripts/check-web-client.mjs"
