# The image of this project's box: everything its agents need beyond the minions box image.
# Rebuild with `minions box rebuild` after a change.
FROM minions-box

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv python3-pip \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
