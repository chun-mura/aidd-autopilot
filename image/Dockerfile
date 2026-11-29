# node:22-bookworm digest resolved 2026-07-13. Bump by re-pulling the tag and
# updating this digest; keep the date so the previous pin is traceable.
FROM node:22-bookworm@sha256:a25c9934ff6382cd4f08b6bc26c82bf4ea69b1e6f8dabfb2ead457374127c365

# Base tooling: git, gh, jq, ripgrep, python3 (aidd hooks use python3). python3-pip and python3-venv
# let a repository's setup install Python dependencies into a venv (PEP 668 blocks a system-wide pip).
RUN apt-get update && apt-get install -y --no-install-recommends \
      git jq ripgrep python3 python3-pip python3-venv ca-certificates curl \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y gh \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code@2.1.216

# Go toolchain for repositories whose setup runs go commands. The version and the per-architecture
# sha256 come from the go.dev release metadata (https://go.dev/dl/?mode=json); bump them together.
# GOTOOLCHAIN=local stops go from fetching another toolchain at run time, so the pin is the one used.
ARG GO_VERSION=1.27.4
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) go_sha256=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840 ;; \
      arm64) go_sha256=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92 ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${arch}.tar.gz" -o /tmp/go.tar.gz \
 && echo "${go_sha256}  /tmp/go.tar.gz" | sha256sum -c - \
 && tar -C /usr/local -xzf /tmp/go.tar.gz \
 && rm /tmp/go.tar.gz \
 && ln -s /usr/local/go/bin/go /usr/local/bin/go \
 && ln -s /usr/local/go/bin/gofmt /usr/local/bin/gofmt
ENV GOTOOLCHAIN=local

# Fixed identities. The coordinator (uid 10000) runs the publish stage and holds no model or
# GitHub credential at rest. The workflow (uid 10001) is the only identity that runs the model
# child, and it owns the workspace tmpfs. Both avoid the node image's uid 1000.
RUN groupadd --system --gid 10000 coordinator \
 && useradd --system --uid 10000 --gid 10000 --home-dir /home/coordinator --no-create-home coordinator \
 && groupadd --system --gid 10001 workflow \
 && useradd --system --uid 10001 --gid 10001 --home-dir /home/workflow --no-create-home workflow

# Mount points for the stages. The root filesystem is read-only at run time, so every place a
# stage writes is a tmpfs or volume mounted by the host, and these directories only anchor them.
RUN mkdir -p /workspace /run/aidd-input /run/aidd-output /run/aidd-publish /run/aidd-test-remote \
      /quarantine /scratch /claude-config /home/coordinator /home/workflow \
 && chmod 0755 /workspace /run/aidd-input /run/aidd-output /run/aidd-publish /run/aidd-test-remote \
      /quarantine /scratch /claude-config /home/coordinator /home/workflow

# Plugin sources are fixed by image/vendor/LOCK.json. The marketplace-name overlay only adapts the
# upstream development manifest to aidd's dependency name; the immutable vendor copy remains
# available for lock verification and provenance.
#
# The plugins are installed into a seed directory, not into a home directory. At run time the
# agent stage copies this seed onto a tmpfs, because the image root filesystem is read-only.
ENV CLAUDE_CONFIG_DIR=/opt/claude-seed
COPY image/vendor/ /opt/aidd-autopilot/vendor/
RUN mkdir -p /opt/claude-seed \
 && cp -R /opt/aidd-autopilot/vendor/superpowers /opt/aidd-autopilot/superpowers-marketplace \
 && python3 -c 'import json; p="/opt/aidd-autopilot/superpowers-marketplace/.claude-plugin/marketplace.json"; d=json.load(open(p)); d["name"]="superpowers-marketplace"; open(p,"w").write(json.dumps(d))' \
 && claude plugin marketplace add /opt/aidd-autopilot/superpowers-marketplace \
 && claude plugin marketplace add /opt/aidd-autopilot/vendor/aidd \
 && claude plugin install superpowers@superpowers-marketplace \
 && claude plugin install aidd@aidd \
 && chmod -R a+rX /opt/claude-seed

# The runner, the ingest and publish stages, and the workflow are bundled by scripts/build-image.sh
# before the Docker build. GitHub Issue/PR code is deliberately absent from this image.
COPY packages/runner/dist/cli.js /opt/aidd-autopilot/runner.js
COPY packages/runner/dist/ingest.js /opt/aidd-autopilot/ingest.js
COPY packages/runner/dist/publish.js /opt/aidd-autopilot/publish.js
COPY packages/workflow-aidd/dist/cli.js /opt/aidd-autopilot/workflow.js
COPY packages/workflow-aidd/assets/ /opt/assets/

# Default identity is the coordinator. Every stage sets its own user at run time, and the agent
# stage's parent runs as root only to switch the workflow child to uid 10001.
ENV HOME=/home/coordinator
WORKDIR /workspace
USER 10000:10000
ENTRYPOINT ["node", "/opt/aidd-autopilot/runner.js"]
