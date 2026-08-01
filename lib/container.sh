# Container runtime abstraction. AP_RUNTIME is the runtime command (docker).
# Swapping to a VM-based runtime later means replacing these three functions.

# Egress restriction (AP_EGRESS=allowlist): the runner joins an --internal
# network with no route out; its only egress is a squid sidecar connected
# to both that network and the default bridge, which admits CONNECT/HTTP
# solely to the domains below (plus config egress_allowlist). Non-proxy
# traffic is blocked by the network itself, so the default is deny.
# Defaults cover the pipeline's own needs (Anthropic API/auth, GitHub) and
# the package registries the verify phase hits when target repos install
# dependencies.
AP_EGRESS_DEFAULT_DOMAINS="${AP_EGRESS_DEFAULT_DOMAINS:-api.anthropic.com console.anthropic.com claude.ai statsig.anthropic.com github.com api.github.com codeload.github.com objects.githubusercontent.com raw.githubusercontent.com registry.npmjs.org registry.yarnpkg.com pypi.org files.pythonhosted.org crates.io static.crates.io index.crates.io proxy.golang.org sum.golang.org repo.maven.apache.org rubygems.org}"

AP_EGRESS_NET="aidd-autopilot-egress"
AP_EGRESS_PROXY="aidd-autopilot-proxy"

_egress_domains() {
  printf '%s' "$AP_EGRESS_DEFAULT_DOMAINS${AP_EGRESS_EXTRA:+ $AP_EGRESS_EXTRA}"
}

# Make sure the internal network and a proxy with the current allowlist
# exist before a runner starts. Recreates the proxy when the domain set
# changed. Failures propagate: if the restriction cannot be set up, the
# task must not start unrestricted.
container_ensure_egress() {
  [ "${AP_EGRESS:-}" = "allowlist" ] || return 0
  "$AP_RUNTIME" network inspect "$AP_EGRESS_NET" > /dev/null 2>&1 \
    || "$AP_RUNTIME" network create --internal "$AP_EGRESS_NET" > /dev/null
  local domains current running container_image configured_image
  domains=$(_egress_domains)
  current=$("$AP_RUNTIME" inspect -f '{{range .Config.Env}}{{println .}}{{end}}' \
    "$AP_EGRESS_PROXY" 2>/dev/null | sed -n 's/^AP_EGRESS_DOMAINS=//p')
  running=$("$AP_RUNTIME" inspect -f '{{.State.Running}}' "$AP_EGRESS_PROXY" 2>/dev/null)
  container_image=$("$AP_RUNTIME" inspect -f '{{.Image}}' "$AP_EGRESS_PROXY" 2>/dev/null)
  configured_image=$("$AP_RUNTIME" image inspect -f '{{.Id}}' "$AP_PROXY_IMAGE" 2>/dev/null)
  if [ "$current" = "$domains" ] && [ "$running" = "true" ] \
    && [ -n "$container_image" ] && [ "$container_image" = "$configured_image" ]; then
    return 0
  fi
  "$AP_RUNTIME" rm -f "$AP_EGRESS_PROXY" > /dev/null 2>&1 || true
  "$AP_RUNTIME" run -d --name "$AP_EGRESS_PROXY" --restart unless-stopped \
    --security-opt no-new-privileges \
    -e "AP_EGRESS_DOMAINS=$domains" "$AP_PROXY_IMAGE" > /dev/null
  "$AP_RUNTIME" network connect "$AP_EGRESS_NET" "$AP_EGRESS_PROXY"
}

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
  if [ "${AP_EGRESS:-}" = "allowlist" ]; then
    local proxy_url="http://$AP_EGRESS_PROXY:3128"
    CONTAINER_RUN_ARGS+=(
      --network "$AP_EGRESS_NET"
      -e "HTTP_PROXY=$proxy_url"  -e "http_proxy=$proxy_url"
      -e "HTTPS_PROXY=$proxy_url" -e "https_proxy=$proxy_url"
      -e "NO_PROXY=localhost,127.0.0.1" -e "no_proxy=localhost,127.0.0.1"
    )
  fi
}

container_start() {
  container_ensure_egress
  _container_build_run_args "$1" "$2" "$3"
  "$AP_RUNTIME" run -d "${CONTAINER_RUN_ARGS[@]}" "$AP_IMAGE"
}

# Foreground variant for dry runs: same wiring, --rm, no detach.
container_start_fg() {
  local AP_DRY_RUN=1
  container_ensure_egress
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
