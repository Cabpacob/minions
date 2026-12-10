#!/usr/bin/env bash
# Live check of the box container (docs/design/boxes.md, step 0.1): builds the box image, starts a container on
# a temporary box directory and checks that it is locked down, that everything it writes lands in box/internal
# and that Claude Code starts inside tmux. Prints PASS or FAIL per criterion and exits non-zero on any FAIL.
#
#   scripts/check-box.sh            run the checks and remove the container
#   scripts/check-box.sh --keep     leave the container and its box for a manual login check; the last lines
#                                   say how to attach
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEEP=0; [ "${1:-}" = "--keep" ] && KEEP=1
IMAGE="minions-box:check"
NAME="minions-box-check-$$"
TMP="$(mktemp -d)"
BOX="$TMP/box"
FAILED=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
in_box() { docker exec "$NAME" "$@"; }
cleanup() {
  if [ "$KEEP" = 1 ]; then
    echo "kept: container $NAME, box $BOX"
    echo "  attach:  docker exec -it $NAME tmux attach -t agent"
    echo "  remove:  docker rm -f $NAME && rm -rf $TMP"
  else
    docker rm -f "$NAME" >/dev/null 2>&1
    rm -rf "$TMP"
  fi
}
trap cleanup EXIT

# Image: the packed CLI of this checkout plus the pinned tools.
(cd "$ROOT" && npm run build >/dev/null && npm pack --silent --pack-destination "$TMP" >/dev/null) || { echo "npm pack failed"; exit 2; }
mkdir "$TMP/ctx" && mv "$TMP"/minions-*.tgz "$TMP/ctx/minions.tgz" && cp "$ROOT/docker/box/Dockerfile" "$TMP/ctx/"
check "the image builds" "docker build -q -t $IMAGE $TMP/ctx"

# Box: everything writable comes from here; passwd and group give the host uid the name `agent`.
mkdir -p "$BOX/internal/home" "$BOX/internal/workspace" "$BOX/internal/tmp" "$BOX/etc"
printf 'root:x:0:0:root:/root:/bin/sh\nagent:x:%s:%s::/home/agent:/bin/bash\n' "$(id -u)" "$(id -g)" > "$BOX/etc/passwd"
printf 'root:x:0:\nagent:x:%s:\n' "$(id -g)" > "$BOX/etc/group"
docker run -d --name "$NAME" --init --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --pids-limit 512 --memory 6g --cpus 4 \
  -v "$BOX/internal/home:/home/agent" -v "$BOX/internal/workspace:/workspace" -v "$BOX/internal/tmp:/tmp" \
  -v "$BOX/etc/passwd:/etc/passwd:ro" -v "$BOX/etc/group:/etc/group:ro" \
  "$IMAGE" >/dev/null || { fail "the container starts"; exit 1; }
pass "the container starts"

for tool in "claude --version" "tmux -V" "git --version" "backlog --version" "minions --version"; do
  check "inside: $tool" "in_box $tool"
done
check "the user is agent with home /home/agent" "[ \"\$(in_box sh -c 'whoami; echo \$HOME' | tr '\n' ' ')\" = 'agent /home/agent ' ]"

inspect() { docker inspect -f "$1" "$NAME"; }
check "root filesystem is read-only" "[ \"\$(inspect '{{.HostConfig.ReadonlyRootfs}}')\" = true ]"
check "not privileged, all capabilities dropped" "[ \"\$(inspect '{{.HostConfig.Privileged}} {{.HostConfig.CapDrop}}')\" = 'false [ALL]' ]"
check "no-new-privileges is set" "inspect '{{.HostConfig.SecurityOpt}}' | grep -q no-new-privileges"
check "no Docker socket, no host network or pid namespace" "! inspect '{{range .Mounts}}{{.Source}} {{end}}' | grep -q docker.sock && [ \"\$(inspect '{{.HostConfig.NetworkMode}} {{.HostConfig.PidMode}}')\" != 'host host' ] && [ \"\$(inspect '{{.HostConfig.PidMode}}')\" != host ]"
check "every mount comes from the box" "[ -z \"\$(inspect '{{range .Mounts}}{{println .Source}}{{end}}' | grep -v \"^$BOX/\" | grep -v '^\$')\" ]"

for path in /etc/x /usr/local/x /opt/x /var/tmp/x /root/x /x; do
  check "a write to $path fails" "! in_box touch $path"
done
check "writes inside the mounts work" "in_box sh -c 'echo a > /home/agent/a && echo b > /workspace/b && echo c > /tmp/c'"
check "the host sees them in box/internal, owned by this user" "[ \"\$(stat -c %u $BOX/internal/home/a $BOX/internal/workspace/b $BOX/internal/tmp/c | sort -u)\" = \"\$(id -u)\" ]"

# Claude Code in tmux: the terminal UI must come up (its first screen asks to log in or to pick a theme).
in_box tmux new-session -d -s agent -x 120 -y 40 -c /workspace claude
sleep 8
check "Claude Code runs in a tmux session" "in_box tmux has-session -t agent"
check "its screen is drawn" "[ \$(in_box tmux capture-pane -p -t agent | tr -d '[:space:]' | wc -c) -gt 40 ]"
in_box tmux capture-pane -p -t agent | sed -n '1,12p' | sed 's/^/      | /'

# Docker itself adds /usr/sbin/docker-init for --init; nothing else may differ from the image.
check "nothing was written outside the mounts (docker diff is empty)" "[ -z \"\$(docker diff $NAME | grep -vxE 'C /usr|C /usr/sbin|A /usr/sbin/docker-init')\" ]"
docker restart -t 2 "$NAME" >/dev/null
check "files survive a container restart" "[ \"\$(in_box cat /home/agent/a /workspace/b)\" = \"\$(printf 'a\nb')\" ]"

exit $FAILED
