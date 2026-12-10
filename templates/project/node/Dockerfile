# The image of this project's box: everything its agents need beyond the minions box image, which already has
# Node.js and npm. Rebuild with `minions box rebuild` after a change.
FROM minions-box

RUN npm install -g --no-fund --no-audit pnpm && npm cache clean --force
