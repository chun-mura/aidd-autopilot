# Test-only layer over a built runner image, like fake-claude. The claude stub runs the toolchain
# the deps stage prepared (go build and go test, a python import from .venv) in the agent stage,
# and commits the results, so the test can read them back from the branch. It never contacts a model.
ARG BASE_IMAGE=aidd-autopilot-runner:latest
FROM ${BASE_IMAGE}
USER root
COPY claude /usr/local/bin/claude
RUN chmod 0755 /usr/local/bin/claude
USER 10000:10000
