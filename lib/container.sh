# Container runtime abstraction. AP_RUNTIME is the runtime command (docker).
# Swapping to a VM-based runtime later means replacing these three functions.

# Build the shared `docker run` argument list into CONTAINER_RUN_ARGS and
# export secrets under their target names so docker inherits them via a
# value-less `-e NAME`, keeping tokens out of argv (visible via ps /
# docker inspect .Args). Shared by container_start and container_start_fg
# so the wiring cannot drift between the two.
_container_build_run_args() {
  local repo="$1" num="$2" log_dir="$3" auth_var
  export GH_TOKEN="$AP_GH_TOKEN"
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    export CLAUDE_CODE_OAUTH_TOKEN="$AP_ANTHROPIC_TOKEN"
    auth_var="CLAUDE_CODE_OAUTH_TOKEN"
  else
    export ANTHROPIC_API_KEY="$AP_ANTHROPIC_TOKEN"
    auth_var="ANTHROPIC_API_KEY"
  fi
  CONTAINER_RUN_ARGS=(
    --security-opt no-new-privileges
    --memory "$AP_MEMORY"
    --pids-limit "$AP_PIDS_LIMIT"
    -e "AP_REPO=$repo"
    -e "AP_ISSUE=$num"
    -e "AP_MAX_USD=$AP_MAX_USD"
    -e "AP_DRY_RUN=${AP_DRY_RUN:-0}"
    -e GH_TOKEN
    -e "$auth_var"
    -v "$log_dir:/work/artifacts"
  )
}

container_start() {
  _container_build_run_args "$1" "$2" "$3"
  "$AP_RUNTIME" run -d "${CONTAINER_RUN_ARGS[@]}" "$AP_IMAGE"
}

# Foreground variant for dry runs: same wiring, --rm, no detach.
container_start_fg() {
  local AP_DRY_RUN=1
  _container_build_run_args "$1" "$2" "$3"
  "$AP_RUNTIME" run --rm "${CONTAINER_RUN_ARGS[@]}" "$AP_IMAGE"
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
