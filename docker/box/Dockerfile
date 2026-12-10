# The minions box image, the base of every project's image (docs/design/boxes.md, "Architecture").
# Build context: this file and the packed minions CLI as minions.tgz (`npm pack`).
# Base pinned by multi-arch index digest (node:22-bookworm-slim, resolved 2026-10-19).
FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392

ARG CLAUDE_CODE_VERSION=2.1.341
ARG BACKLOG_MD_VERSION=1.54.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends git tmux ca-certificates ripgrep less procps curl xz-utils unzip \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

COPY minions.tgz /tmp/minions.tgz
RUN npm install -g --no-fund --no-audit \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "backlog.md@${BACKLOG_MD_VERSION}" /tmp/minions.tgz \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/* \
 && mkdir -p /home/agent /workspace

# The root filesystem is mounted read-only, so Claude Code cannot update itself in place.
ENV HOME=/home/agent DISABLE_AUTOUPDATER=1 LANG=C.UTF-8
WORKDIR /workspace
CMD ["sleep", "infinity"]
