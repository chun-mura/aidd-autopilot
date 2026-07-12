FROM node:22-bookworm

# Base tooling: git, gh, jq, ripgrep, python3 (aidd hooks use python3).
RUN apt-get update && apt-get install -y --no-install-recommends \
      git jq ripgrep python3 ca-certificates curl \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y gh \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code

RUN useradd -m runner
USER runner
ENV HOME=/home/runner

# Bake in the plugins the pipeline depends on. Marketplaces are public repos;
# no credentials are used or stored at build time.
RUN claude plugin marketplace add chun-mura/aidd \
 && claude plugin marketplace add obra/superpowers-marketplace \
 && claude plugin install aidd@aidd \
 && claude plugin install superpowers@superpowers-marketplace

COPY --chown=runner lib/github.sh /opt/aidd-autopilot/lib/github.sh
COPY --chown=runner pipeline/ /opt/aidd-autopilot/pipeline/

WORKDIR /work
ENTRYPOINT ["/opt/aidd-autopilot/pipeline/driver.sh"]
