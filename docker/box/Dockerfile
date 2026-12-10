# The minions box image, the base of every project's image (docs/design/boxes.md, "Architecture").
# Build context: the minions package root (package.json, dist/, templates/; see Dockerfile.dockerignore).
# Base pinned by multi-arch index digest (node:22-bookworm-slim, resolved 2026-10-19).
FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392

ARG CLAUDE_CODE_VERSION=2.1.341
ARG BACKLOG_MD_VERSION=1.54.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends git tmux ca-certificates ripgrep less procps curl xz-utils unzip \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

RUN npm install -g --no-fund --no-audit \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "backlog.md@${BACKLOG_MD_VERSION}" \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/* \
 && mkdir -p /home/agent /workspace

COPY docker/box/tmux.conf /etc/tmux.conf
# The MCP servers every agent of the box starts with; a project's image replaces this file.
COPY docker/box/mcp.json /etc/minions/mcp.json
# `playwright-mcp --extension --executable-path` for the owner's Chrome on the host.
COPY --chmod=0755 docker/box/host-browser /usr/local/bin/minions-host-browser
# Claude Code settings no agent can override: no git push, secrets masked in tool output, a sync request after each turn.
COPY docker/box/managed-settings.json /etc/claude-code/managed-settings.json
# Git hooks for every repository in the box: a secret check before a commit, then the repository's own hooks.
COPY docker/box/git-hooks/ /opt/minions/git-hooks/
RUN chmod 0755 /opt/minions/git-hooks/forward /opt/minions/git-hooks/pre-commit \
 && for h in applypatch-msg pre-applypatch post-applypatch prepare-commit-msg commit-msg post-commit pre-merge-commit pre-rebase \
             post-checkout post-merge pre-push post-rewrite pre-auto-gc; do ln -s forward "/opt/minions/git-hooks/$h"; done \
 && git config --system core.hooksPath /opt/minions/git-hooks
COPY package.json /opt/minions/pkg/package.json
COPY dist/ /opt/minions/pkg/dist/
COPY templates/ /opt/minions/pkg/templates/
RUN chmod 0755 /opt/minions/pkg/dist/cli.js && ln -s /opt/minions/pkg/dist/cli.js /usr/local/bin/minions

# The root filesystem is mounted read-only, so Claude Code cannot update itself in place.
ENV HOME=/home/agent DISABLE_AUTOUPDATER=1 LANG=C.UTF-8
WORKDIR /workspace
CMD ["sleep", "infinity"]
