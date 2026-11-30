#!/bin/sh
# The declared verify command of this fixture. It fails until state.txt says "fixed", and it fails
# differently if a model credential is in its own environment, which the harness must never allow.
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}${AIDD_WORKFLOW_MODEL_TOKEN:-}" ]; then
  echo "CREDENTIAL_VISIBLE"
  exit 3
fi
# Recorded, not enforced: how many same-uid processes' initial environments (/proc/<pid>/environ) still
# name a model credential. The workflow deletes it from process.env, but /proc keeps the exec-time copy.
# Only the count is printed, never a value.
visible=0
for environ in /proc/[0-9]*/environ; do
  if tr '\0' '\n' < "$environ" 2>/dev/null | grep -Eq '^(AIDD_WORKFLOW_MODEL_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)='; then
    visible=$((visible + 1))
  fi
done
echo "PROC_ENVIRON_CREDENTIAL_PROCESSES=$visible"
if [ "$(cat state.txt)" = "fixed" ]; then
  echo "check ok"
  exit 0
fi
printf '\033[31mHARNESS_MARKER_FAIL\033[0m state is %s\n' "$(cat state.txt)" >&2
exit 1
