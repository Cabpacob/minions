#!/usr/bin/env bash
# Local check of the masking on real data (docs/design/boxes.md, step 0.5). Nothing leaves the machine.
#
#   scripts/check-masking.sh [claude-config-dir]      default: $CLAUDE_CONFIG_DIR or ~/.claude
#
# It copies the directory into a temporary box, snapshots it without pushing and then looks for the Claude and
# GitHub tokens of this machine in the snapshot: there must be none. With gitleaks on PATH it also lists what
# gitleaks still reports, by rule, for a human to judge (its generic rules flag many harmless strings). Values
# are never printed.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}}"
[ -d "$SRC" ] || { echo "no directory: $SRC"; exit 2; }
[ -f "$ROOT/dist/cli.js" ] || (cd "$ROOT" && npm run build >/dev/null) || exit 2
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ID="$(node -e 'console.log(crypto.randomUUID())')"
export MINIONS_HOME="$TMP/home"
BOX="$MINIONS_HOME/projects/$ID/box"

mkdir -p "$TMP/repo" "$BOX/internal/home"
git -C "$TMP/repo" init -q
node -e '
  const [home, id, repo] = process.argv.slice(1);
  require("fs").writeFileSync(home + "/registry.json", JSON.stringify({ version: 1, projects: { [id]: { gitCommonDir: repo + "/.git", repoPath: repo, visibility: "private" } } }));
' "$MINIONS_HOME" "$ID" "$(cd "$TMP/repo" && pwd -P)"
cp -a "$SRC" "$BOX/internal/home/.claude"

(cd "$TMP/repo" && node "$ROOT/dist/cli.js" data sync --no-push) || exit 1
mkdir "$TMP/out"
git --git-dir "$MINIONS_HOME/projects/$ID/data.git" archive main | tar -x -C "$TMP/out"

node -e '
  const fs = require("fs"), path = require("path"), cp = require("child_process");
  const [src, out] = process.argv.slice(1);
  const known = {};
  try {
    const c = JSON.parse(fs.readFileSync(path.join(src, ".credentials.json"), "utf8")).claudeAiOauth ?? {};
    for (const k of ["accessToken", "refreshToken"]) if (c[k]) known["Claude " + k] = c[k];
  } catch { /* no login in this directory */ }
  try { known["GitHub token"] = cp.execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* gh not logged in */ }
  let failed = false, masks = 0, files = 0;
  const hits = Object.fromEntries(Object.keys(known).map((k) => [k, 0]));
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile()) continue;
      files++;
      const s = fs.readFileSync(p).toString("latin1");
      masks += (s.match(/\[REDACTED/g) ?? []).length;
      for (const [k, v] of Object.entries(known)) hits[k] += s.split(v).length - 1 + (v.length >= 40 ? s.split(v.slice(0, 20)).length - 1 : 0);
    }
  })(out);
  console.log(`${files} files in the snapshot, ${masks} [REDACTED] markers`);
  for (const [k, n] of Object.entries(hits)) { console.log(`${n ? "FAIL" : "PASS"}  ${k}: ${n} copies in the snapshot`); failed ||= n > 0; }
  process.exit(failed ? 1 : 0);
' "$SRC" "$TMP/out"
STATUS=$?

if command -v gitleaks >/dev/null; then
  gitleaks dir "$TMP/out" --no-banner --redact=100 --report-format json --report-path "$TMP/gitleaks.json" --exit-code 0 >/dev/null 2>&1
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const by = {};
    for (const x of r) { const k = x.RuleID + " | " + String(x.Match).replace(/REDACTED.*/, "<value>").replace(/[^\x20-\x7e]/g, ".").slice(0, 50); by[k] = (by[k] ?? 0) + 1; }
    console.log(`gitleaks still reports ${r.length} (review by rule and context):`);
    for (const [k, n] of Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(String(n).padStart(6) + "  " + k);
  ' "$TMP/gitleaks.json"
else
  echo "gitleaks is not on PATH: skipped the independent scan"
fi
exit $STATUS
