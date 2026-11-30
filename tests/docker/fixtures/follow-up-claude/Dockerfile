# Test-only layer over a built runner image. It replaces the claude CLI with the follow-up stub. It is never
# built by scripts/build-image.sh and never referenced by configuration.
ARG BASE_IMAGE=aidd-autopilot-runner:latest
FROM ${BASE_IMAGE}
USER root
COPY claude /usr/local/bin/claude
RUN chmod 0755 /usr/local/bin/claude
USER 10000:10000
