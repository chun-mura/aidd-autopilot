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

RUN npm install -g @anthropic-ai/claude-code@2.1.207

RUN useradd -m runner
# Pre-create /work owned by runner so clones and bind mounts work on hosts
# where the directory would otherwise default to root ownership.
RUN mkdir -p /work && chown runner /work
USER runner
ENV HOME=/home/runner

# Bake in the plugins the pipeline depends on. Marketplaces are public repos;
# no credentials are used or stored at build time.
# NOTE (supply chain): the plugin CLI has no version-pinning mechanism, so
# these marketplaces are pulled at their latest HEAD each build. A compromised
# upstream repo would be baked into the image. Mitigation for Phase 2:
# vendor the plugin sources at a fixed commit. Tracked in the design spec.
RUN claude plugin marketplace add chun-mura/aidd \
 && claude plugin marketplace add obra/superpowers-marketplace \
 && claude plugin install aidd@aidd \
 && claude plugin install superpowers@superpowers-marketplace

COPY --chown=runner lib/github.sh /opt/aidd-autopilot/lib/github.sh
COPY --chown=runner pipeline/ /opt/aidd-autopilot/pipeline/

WORKDIR /work
ENTRYPOINT ["/opt/aidd-autopilot/pipeline/driver.sh"]
