# Test-only layer over a built runner image, like fake-claude. The claude stub fixes the fixture's
# failing verify command only in the fix phase, so the test can see the harness run, fail, hand the
# output to the fix phase, and run again. It never contacts a model.
ARG BASE_IMAGE=aidd-autopilot-runner:latest
FROM ${BASE_IMAGE}
USER root
COPY claude /usr/local/bin/claude
RUN chmod 0755 /usr/local/bin/claude
USER 10000:10000
