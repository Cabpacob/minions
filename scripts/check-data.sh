#!/usr/bin/env bash
# Live check of the data sync (docs/design/boxes.md, step 0.4): real git, real GitHub, the built CLI.
# It creates one temporary PRIVATE repository on the account `gh` is logged in to, pushes a snapshot of a
# sample box to it, clones it back and checks the content, then checks that a public or missing push target
# is refused. It also creates a private main repository <name> and checks that box branches reach it, and that
# they do not reach a public one. Both repositories are deleted at the end when the gh token has the delete_repo
# scope; otherwise their names are printed. Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
# MINIONS_CHECK_REPO=<name> reuses the repositories <name> and <name>-data that an earlier run left behind.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="node $ROOT/dist/cli.js"
TMP="$(mktemp -d)"
ID="$(node -e 'console.log(crypto.randomUUID())')"
NAME="${MINIONS_CHECK_REPO:-minions-check-$(node -e 'console.log(crypto.randomBytes(4).toString("hex"))')}"
OWNER="$(gh api user --jq .login)" || { echo "gh is not logged in"; exit 2; }
DATA="$OWNER/$NAME-data"
export MINIONS_HOME="$TMP/home"
BOX="$MINIONS_HOME/projects/$ID/box"
FAILED=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
cleanup() {
  rm -rf "$TMP"
  for r in "$DATA" "$OWNER/$NAME"; do
    if gh repo delete "$r" --yes >/dev/null 2>&1; then echo "deleted $r"
    elif gh api "repos/$r" >/dev/null 2>&1; then echo "LEFT ON GITHUB, delete it by hand: $r"; fi
  done
}
trap cleanup EXIT

[ -f "$ROOT/dist/cli.js" ] || (cd "$ROOT" && npm run build >/dev/null) || exit 2

# A registered project whose origin names a main repository; only its name matters here.
REPO="$TMP/repo"
mkdir -p "$REPO" "$MINIONS_HOME"
git -C "$REPO" init -q
git -C "$REPO" remote add origin "git@github.com:$OWNER/$NAME.git"
node -e '
  const [home, id, repo] = process.argv.slice(1);
  require("fs").writeFileSync(home + "/registry.json", JSON.stringify({ version: 1, projects: { [id]: { gitCommonDir: repo + "/.git", repoPath: repo, visibility: "private" } } }));
' "$MINIONS_HOME" "$ID" "$(cd "$REPO" && pwd -P)"
cd "$REPO"

check "init creates the data repository" "$CLI data init"
# A reused repository already has snapshots: continue from them, so the push is a fast-forward.
git --git-dir "$MINIONS_HOME/projects/$ID/data.git" fetch -q origin main:main 2>/dev/null
check "GitHub reports it private" "[ \"\$(gh api repos/$DATA --jq .visibility)\" = private ]"

# A sample box: a credentials file, a transcript that repeats its token, an .env, a nested repository, a cache.
TOKEN="sk-ant-oat01-$(node -e 'console.log(crypto.randomBytes(24).toString("base64url"))')"
mkdir -p "$BOX/internal/home/.claude/projects/-workspace" "$BOX/internal/workspace/app/node_modules/x" "$BOX/internal/workspace/app/.git" "$BOX/external/claude"
printf '{"claudeAiOauth":{"accessToken":"%s"}}' "$TOKEN" > "$BOX/internal/home/.claude/.credentials.json"
printf '{"text":"the token is %s, keep it"}\n' "$TOKEN" > "$BOX/internal/home/.claude/projects/-workspace/session.jsonl"
printf 'API_TOKEN=%s\n' "$TOKEN" > "$BOX/internal/workspace/app/.env"
echo 'export {};' > "$BOX/internal/workspace/app/main.ts"
echo '[core]' > "$BOX/internal/workspace/app/.git/config"
echo 'x' > "$BOX/internal/workspace/app/node_modules/x/index.js"
echo '{}' > "$BOX/external/claude/history.jsonl"

# A working file in which a look-alike must survive (data-exact), and a note with the same line that is not listed.
LOOKALIKE="token=$(printf '%s' 4f3c2b1a 0d9e8f7a 6b5c4d3e 2f1a0b9c 8d7e)"
printf 'api: https://careers.example.com/positions?%s\nkey: %s\n' "$LOOKALIKE" "$TOKEN" > "$BOX/internal/workspace/app/boards.yml"
cp "$BOX/internal/workspace/app/boards.yml" "$BOX/internal/workspace/app/notes.md"
printf '# saved as they are but for the known secret values\ninternal/workspace/app/boards.yml\n' > "$BOX/data-exact"

# A folder that is left out, with one folder inside it that is kept.
mkdir -p "$BOX/internal/tmp/test-leftover" "$BOX/internal/tmp/claude-1000/scratchpad"
echo junk > "$BOX/internal/tmp/test-leftover/a.html"; echo result > "$BOX/internal/tmp/claude-1000/scratchpad/result.md"
printf 'internal/tmp/**\n!internal/tmp/claude-*/**\n' > "$BOX/data-exclude"

check "sync pushes a snapshot" "$CLI data sync"
check "status says it is pushed" "$CLI data status --json | grep -q '\"pushed\":true'"

CLONE="$TMP/clone"
check "the data repository can be cloned" "git clone -q git@github.com:$DATA.git $CLONE"
check "the transcript is there" "[ -f $CLONE/internal/home/.claude/projects/-workspace/session.jsonl ]"
check "the external agent's files are there" "[ -f $CLONE/external/claude/history.jsonl ]"
check "the token is nowhere in the clone" "! grep -rqF -- $TOKEN $CLONE"
check "the token is nowhere in its history" "! git -C $CLONE log -p --all | grep -qF -- $TOKEN"
check "the masked transcript kept its length" "[ \$(wc -c < $CLONE/internal/home/.claude/projects/-workspace/session.jsonl) = \$(wc -c < $BOX/internal/home/.claude/projects/-workspace/session.jsonl) ]"
check "secret files keep their keys and no value" "grep -qx 'API_TOKEN=\[REDACTED\]' $CLONE/internal/workspace/app/.env && grep -q '\"accessToken\": \"\[REDACTED\]\"' $CLONE/internal/home/.claude/.credentials.json"
check "a file of data-exact keeps what only looks like a secret, and the same line elsewhere is masked" "grep -qF -- '$LOOKALIKE' $CLONE/internal/workspace/app/boards.yml && ! grep -qF -- '$LOOKALIKE' $CLONE/internal/workspace/app/notes.md && grep -q 'REDACTED' $CLONE/internal/workspace/app/boards.yml"
check "a line with ! keeps a folder inside one that is left out" "[ -f $CLONE/internal/tmp/claude-1000/scratchpad/result.md ] && [ ! -e $CLONE/internal/tmp/test-leftover ]"
check "nested .git and node_modules stay out" "[ ! -e $CLONE/internal/workspace/app/.git ] && [ ! -e $CLONE/internal/workspace/app/node_modules ]"
check "status names what was left out" "$CLI data status | grep -q 'node_modules'"

# Restore on a machine without a local copy: a fresh data root, the same project.
RESTORED="$TMP/home2"
mkdir -p "$RESTORED" && cp "$MINIONS_HOME/registry.json" "$RESTORED/"
check "restore rebuilds the box from GitHub" "MINIONS_HOME=$RESTORED $CLI data init && MINIONS_HOME=$RESTORED $CLI data restore"
check "the restored transcript equals the pushed one" "cmp $RESTORED/projects/$ID/box/internal/home/.claude/projects/-workspace/session.jsonl $CLONE/internal/home/.claude/projects/-workspace/session.jsonl"
check "the restored box has the .env template and no Claude login file" "grep -qx 'API_TOKEN=\[REDACTED\]' $RESTORED/projects/$ID/box/internal/workspace/app/.env && [ ! -e $RESTORED/projects/$ID/box/internal/home/.claude/.credentials.json ]"

echo 'export const changed = 1;' > "$BOX/internal/workspace/app/main.ts"
check "a second sync pushes the change" "$CLI data sync && git -C $CLONE pull -q && grep -q changed $CLONE/internal/workspace/app/main.ts"

# Box branches: a branch of the project clone (stood in for here by a code ref) reaches a private main repository
# and does not reach a public one.
gh api "repos/$OWNER/$NAME" >/dev/null 2>&1 || gh repo create "$OWNER/$NAME" --private --description "minions live check (temporary)" >/dev/null
BR="check-$(node -e 'console.log(crypto.randomBytes(3).toString("hex"))')"
WORK="$TMP/work"
git init -q "$WORK" && echo code > "$WORK/code.txt" && git -C "$WORK" add code.txt && git -C "$WORK" -c user.name=check -c user.email=check@example.invalid commit -q -m "box work"
git --git-dir "$MINIONS_HOME/projects/$ID/data.git" fetch -q "$WORK" "+HEAD:refs/heads/code/workspace/repo/$BR"
check "sync pushes a box branch to the private main repository" "$CLI data sync | grep -q 'Box branches pushed to $OWNER/$NAME' && git ls-remote git@github.com:$OWNER/$NAME.git refs/heads/$BR | grep -q $BR"
git -C "$REPO" remote set-url origin git@github.com:octocat/Hello-World.git
check "nothing goes to a public main repository" "$CLI data sync | grep -q 'Box branches not pushed to octocat/Hello-World: the repository is public' && ! git ls-remote git@github.com:octocat/Hello-World.git | grep -q $BR"
git -C "$REPO" remote set-url origin "git@github.com:$OWNER/$NAME.git"

# Negative: a push target that is public, or missing, is refused before git push runs (exit code 3, POLICY_DENIED).
GITDIR="$MINIONS_HOME/projects/$ID/data.git"
echo 'export const later = 2;' > "$BOX/internal/workspace/app/main.ts"
git --git-dir "$GITDIR" remote set-url --push origin git@github.com:octocat/Hello-World.git
$CLI data sync >/dev/null 2>&1; CODE=$?
check "a public push target is refused" "[ $CODE = 3 ]"
git --git-dir "$GITDIR" remote set-url --push origin "git@github.com:$OWNER/$NAME-missing.git"
$CLI data sync >/dev/null 2>&1; CODE=$?
check "a missing push target is refused" "[ $CODE = 3 ]"
check "the refused snapshot did not reach GitHub" "git -C $CLONE pull -q && ! grep -q later $CLONE/internal/workspace/app/main.ts"

exit $FAILED
