#!/usr/bin/env bash
# Live check of the project tools (docs/design/boxes.md, stage 3): real GitHub, real Docker, the built CLI.
# `minions project new` creates a temporary private project (two repositories on the account `gh` is logged in
# to), then a second data root stands in for another machine: `minions project add` clones the project there
# and restores its box. The repositories are deleted at the end when the gh token has the delete_repo scope;
# otherwise their names are printed. Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
# MINIONS_CHECK_PROJECT=<name> reuses a project an earlier run left on GitHub and skips its creation.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="node $ROOT/dist/cli.js"
TMP="$(mktemp -d)"
NAME="${MINIONS_CHECK_PROJECT:-minions-check-$(node -e 'console.log(crypto.randomBytes(4).toString("hex"))')}"
OWNER="$(gh api user --jq .login)" || { echo "gh is not logged in"; exit 2; }
FAILED=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
cleanup() {
  for c in $(docker ps -aq --filter "label=minions.check=$NAME" 2>/dev/null); do docker rm -f "$c" >/dev/null 2>&1; done
  for home in "$TMP/home1" "$TMP/home2"; do
    for id in $(ls "$home/projects" 2>/dev/null); do docker rm -f "minions-box-${id:0:8}" >/dev/null 2>&1; done
  done
  rm -rf "$TMP"
  for r in "$OWNER/$NAME" "$OWNER/$NAME-data"; do
    if gh repo delete "$r" --yes >/dev/null 2>&1; then echo "deleted $r"
    elif gh api "repos/$r" >/dev/null 2>&1; then echo "LEFT ON GITHUB, delete it by hand: $r"; fi
  done
}
trap cleanup EXIT

(cd "$ROOT" && npm run build >/dev/null) || { echo "build failed"; exit 2; }
mkdir -p "$TMP/work1" "$TMP/work2"

# This machine.
export MINIONS_HOME="$TMP/home1"
cd "$TMP/work1"
check "project doctor finds what the machine needs" "$CLI project doctor"
if [ -z "${MINIONS_CHECK_PROJECT:-}" ]; then
  check "a dry run creates nothing" "$CLI project new $NAME --yes --dry-run | grep -q 'Would create' && [ ! -e $NAME ] && ! gh api repos/$OWNER/$NAME"
  check "project new creates the project" "$CLI project new $NAME --yes --template node"
  check "the folder has its first commit and the template" "git -C $NAME log --format=%s | grep -q 'Start $NAME' && grep -q pnpm $NAME/.minions/Dockerfile"
  check "the main repository is private and has the commit" "[ \"\$(gh api repos/$OWNER/$NAME --jq .visibility)\" = private ] && git ls-remote git@github.com:$OWNER/$NAME.git refs/heads/main | grep -q \"\$(git -C $NAME rev-parse HEAD)\""
  check "the data repository is private and has a snapshot" "[ \"\$(gh api repos/$OWNER/$NAME-data --jq .visibility)\" = private ] && git ls-remote git@github.com:$OWNER/$NAME-data.git refs/heads/main | grep -q main"
else
  check "project add brings the earlier project here" "$CLI project add $OWNER/$NAME --no-restore"
fi
cd "$NAME"
check "the box runs on the project's own image" "$CLI box status | grep -q ': running on minions-box-'"
check "project list and status show it" "$CLI project list | grep -q \"^$NAME  box running\" && $CLI project status | grep -q 'Box: running'"
check "a second project of that name is refused" "(cd $TMP/work1 && ! $CLI project new $NAME --yes)"
ID1="$(ls "$MINIONS_HOME/projects")"
STAMP="box commit $(date +%s)"
docker exec "minions-box-${ID1:0:8}" sh -c "cd /workspace/repo && date > box.txt && git add box.txt && git commit -q -m '$STAMP' && echo note > /home/agent/note.txt"
BOX_COMMIT="$(docker exec "minions-box-${ID1:0:8}" git -C /workspace/repo rev-parse HEAD)"
check "box down syncs and pushes" "$CLI box down | grep -q 'data synced and pushed'"
check "the box branch reached the private main repository" "git ls-remote git@github.com:$OWNER/$NAME.git refs/heads/main | grep -q '$BOX_COMMIT'"
check "the checkout was moved forward to it" "[ \"\$(git rev-parse HEAD)\" = '$BOX_COMMIT' ] && [ -f box.txt ]"

# Another machine: a fresh data root and an empty work folder.
export MINIONS_HOME="$TMP/home2"
cd "$TMP/work2"
check "project add clones the project and restores its box" "$CLI project add $OWNER/$NAME | grep -q 'Restored the box'"
ID2="$(ls "$MINIONS_HOME/projects")"
BOX2="$MINIONS_HOME/projects/$ID2/box"
check "the restored box has the agent's file and the repository with its commit" "[ \"\$(cat $BOX2/internal/home/note.txt)\" = note ] && git -C $BOX2/internal/workspace/repo log --format=%s | grep -q \"$STAMP\""
cd "$NAME"
check "the box is up there too" "$CLI box status | grep -q ': running'"
check "project remove forgets it and keeps the checkout" "$CLI project remove | grep -q 'Removed' && [ -f README.md ] && ! docker container inspect minions-box-${ID2:0:8}"

exit $FAILED
