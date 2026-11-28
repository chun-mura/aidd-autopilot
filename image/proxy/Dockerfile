# Egress-allowlist squid sidecar. Same pinned base as the runner image so
# both share one trusted digest (see image/Dockerfile for the bump note).
FROM node:22-bookworm@sha256:a25c9934ff6382cd4f08b6bc26c82bf4ea69b1e6f8dabfb2ead457374127c365

RUN apt-get update && apt-get install -y --no-install-recommends squid \
 && rm -rf /var/lib/apt/lists/*

COPY image/proxy/generate-squid-conf.sh image/proxy/entrypoint.sh /opt/aidd-autopilot/
RUN chmod +x /opt/aidd-autopilot/generate-squid-conf.sh /opt/aidd-autopilot/entrypoint.sh

# Start squid as the distro's unprivileged proxy user. The egress container
# runs with --cap-drop ALL, so squid cannot start as root and drop privileges
# (its setgid call fails with EPERM and the process exits 139).
USER proxy
ENTRYPOINT ["/opt/aidd-autopilot/entrypoint.sh"]
