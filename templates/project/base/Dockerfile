# The image of this project's box: everything its agents need beyond the minions box image.
# Rebuild with `minions box rebuild` after a change.
FROM minions-box

# Example: RUN apt-get update && apt-get install -y --no-install-recommends jq && rm -rf /var/lib/apt/lists/*
#
# The box already has two browsers for its agents, as the MCP servers `browser` (headless Chromium inside) and
# `host-browser` (your own Chrome, once you allow it for this project). For other MCP servers put a mcp.json next
# to this file and add: COPY mcp.json /etc/minions/mcp.json
# That file takes the place of the box's own, so copy the two browsers into it if you keep them
# (docker run --rm minions-box cat /etc/minions/mcp.json).
