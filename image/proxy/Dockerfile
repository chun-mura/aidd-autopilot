# Egress-allowlist squid sidecar. Same pinned base as the runner image so
# both share one trusted digest (see image/Dockerfile for the bump note).
FROM node:22-bookworm@sha256:a25c9934ff6382cd4f08b6bc26c82bf4ea69b1e6f8dabfb2ead457374127c365

RUN apt-get update && apt-get install -y --no-install-recommends squid \
 && rm -rf /var/lib/apt/lists/*

COPY image/proxy/generate-squid-conf.sh image/proxy/entrypoint.sh /opt/aidd-autopilot/
RUN chmod +x /opt/aidd-autopilot/generate-squid-conf.sh /opt/aidd-autopilot/entrypoint.sh

# squid starts as root to bind and read its config, then drops to the
# distro's proxy user by itself (cache_effective_user default).
ENTRYPOINT ["/opt/aidd-autopilot/entrypoint.sh"]
