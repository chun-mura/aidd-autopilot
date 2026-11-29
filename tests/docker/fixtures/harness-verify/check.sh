#!/bin/sh
# The declared verify command of this fixture. It fails until state.txt says "fixed", and it fails
# differently if a model credential is visible to it, which the harness must never allow.
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}${AIDD_WORKFLOW_MODEL_TOKEN:-}" ]; then
  echo "CREDENTIAL_VISIBLE"
  exit 3
fi
if [ "$(cat state.txt)" = "fixed" ]; then
  echo "check ok"
  exit 0
fi
printf '\033[31mHARNESS_MARKER_FAIL\033[0m state is %s\n' "$(cat state.txt)" >&2
exit 1
