# node:22-bookworm digest resolved 2026-07-13. Bump by re-pulling the tag and
# updating this digest; keep the date so the previous pin is traceable.
FROM node:22-bookworm@sha256:a25c9934ff6382cd4f08b6bc26c82bf4ea69b1e6f8dabfb2ead457374127c365

# Base tooling: git, gh, jq, ripgrep, python3 (aidd hooks use python3).
RUN apt-get update && apt-get install -y --no-install-recommends \
      git jq ripgrep python3 ca-certificates curl \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y gh \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code@2.1.216

RUN useradd -m runner
# Pre-create /work owned by runner so clones and bind mounts work on hosts
# where the directory would otherwise default to root ownership.
RUN mkdir -p /work && chown runner /work
RUN mkdir -p /run/aidd-input /run/aidd-output && chmod 700 /run/aidd-input /run/aidd-output
USER runner
ENV HOME=/home/runner

# Plugin source snapshots and their upstream commits are fixed by
# image/vendor/LOCK.json. The marketplace-name overlay only adapts the
# upstream development manifest to aidd's dependency name; the immutable
# vendor copy remains available for lock verification and provenance.
COPY --chown=runner image/vendor/ /opt/aidd-autopilot/vendor/
RUN cp -R /opt/aidd-autopilot/vendor/superpowers /opt/aidd-autopilot/superpowers-marketplace \
 && python3 -c 'import json; p="/opt/aidd-autopilot/superpowers-marketplace/.claude-plugin/marketplace.json"; d=json.load(open(p)); d["name"]="superpowers-marketplace"; open(p,"w").write(json.dumps(d))' \
 && claude plugin marketplace add /opt/aidd-autopilot/superpowers-marketplace \
 && claude plugin marketplace add /opt/aidd-autopilot/vendor/aidd \
 && claude plugin install superpowers@superpowers-marketplace \
 && claude plugin install aidd@aidd

# The runner and workflow are bundled by scripts/build-image.sh before the
# Docker build. GitHub Issue/PR code is deliberately absent from this image.
COPY --chown=runner packages/runner/dist/cli.js /opt/aidd-autopilot/runner.js
COPY --chown=runner packages/workflow-aidd/dist/cli.js /opt/aidd-autopilot/workflow.js
COPY packages/workflow-aidd/assets/ /opt/assets/
ENV AIDD_RUNNER_WORKFLOW_COMMAND=/usr/local/bin/node
ENV AIDD_RUNNER_WORKFLOW_ARGUMENTS='["/opt/aidd-autopilot/workflow.js"]'

WORKDIR /work
ENTRYPOINT ["node", "/opt/aidd-autopilot/runner.js"]
