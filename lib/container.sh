# Container runtime abstraction. AP_RUNTIME is the runtime command (docker).
# Swapping to a VM-based runtime later means replacing these three functions.

container_start() {
  local repo="$1" num="$2" log_dir="$3"
  local auth_env
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    auth_env="CLAUDE_CODE_OAUTH_TOKEN=$AP_ANTHROPIC_TOKEN"
  else
    auth_env="ANTHROPIC_API_KEY=$AP_ANTHROPIC_TOKEN"
  fi
  "$AP_RUNTIME" run -d \
    -e "AP_REPO=$repo" \
    -e "AP_ISSUE=$num" \
    -e "AP_MAX_USD=$AP_MAX_USD" \
    -e "AP_DRY_RUN=${AP_DRY_RUN:-0}" \
    -e "GH_TOKEN=$AP_GH_TOKEN" \
    -e "$auth_env" \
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
