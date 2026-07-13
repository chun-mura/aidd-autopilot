# Container runtime abstraction. AP_RUNTIME is the runtime command (docker).
# Swapping to a VM-based runtime later means replacing these three functions.

container_start() {
  local repo="$1" num="$2" log_dir="$3" auth_var
  # Export secrets under their target names so docker inherits them via a
  # value-less `-e NAME`, keeping tokens out of argv (visible via ps /
  # docker inspect .Args).
  export GH_TOKEN="$AP_GH_TOKEN"
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    export CLAUDE_CODE_OAUTH_TOKEN="$AP_ANTHROPIC_TOKEN"
    auth_var="CLAUDE_CODE_OAUTH_TOKEN"
  else
    export ANTHROPIC_API_KEY="$AP_ANTHROPIC_TOKEN"
    auth_var="ANTHROPIC_API_KEY"
  fi
  "$AP_RUNTIME" run -d \
    --security-opt no-new-privileges \
    --memory "$AP_MEMORY" \
    --pids-limit "$AP_PIDS_LIMIT" \
    -e "AP_REPO=$repo" \
    -e "AP_ISSUE=$num" \
    -e "AP_MAX_USD=$AP_MAX_USD" \
    -e "AP_DRY_RUN=${AP_DRY_RUN:-0}" \
    -e GH_TOKEN \
    -e "$auth_var" \
    -v "$log_dir:/work/artifacts" \
    "$AP_IMAGE"
}

container_running() {
  [ "$("$AP_RUNTIME" inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}

container_kill() {
  "$AP_RUNTIME" kill "$1" > /dev/null 2>&1 || true
}

# Save container stdout/stderr to the task's log dir for post-mortem review.
container_capture_logs() {
  "$AP_RUNTIME" logs "$1" > "$2/container.log" 2>&1 || true
}

# Remove the (exited) container so it doesn't linger with injected secrets.
container_remove() {
  "$AP_RUNTIME" rm -f "$1" > /dev/null 2>&1 || true
}
