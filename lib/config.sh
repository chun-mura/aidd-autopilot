# Load and validate ~/.aidd-autopilot/config.json into AP_* globals.

config_load() {
  local path="${1:-$HOME/.aidd-autopilot/config.json}"
  AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"

  if [ ! -f "$path" ]; then
    echo "aidd-autopilot: config not found: $path" >&2
    return 1
  fi
  local mode
  mode=$(stat -f "%Lp" "$path" 2>/dev/null || stat -c "%a" "$path")
  if [ "$mode" != "600" ]; then
    echo "aidd-autopilot: config must be chmod 600 (found $mode): $path" >&2
    return 1
  fi
  if ! jq -e . "$path" > /dev/null 2>&1; then
    echo "aidd-autopilot: config is not valid JSON: $path" >&2
    return 1
  fi

  AP_REPOS=$(jq -r '.repos[]' "$path")
  AP_GH_TOKEN=$(jq -r '.github_token // empty' "$path")
  AP_ANTHROPIC_MODE=$(jq -r '.anthropic_auth_mode // empty' "$path")
  AP_ANTHROPIC_TOKEN=$(jq -r '.anthropic_token // empty' "$path")
  AP_RUNTIME=$(jq -r '.container_runtime // "docker"' "$path")
  AP_IMAGE=$(jq -r '.image // "aidd-autopilot-runner:latest"' "$path")
  AP_MAX_WALL_MIN=$(jq -r '.max_wall_clock_minutes // 120' "$path")
  AP_MAX_USD=$(jq -r '.max_usd_per_task // 10' "$path")
  AP_MEMORY=$(jq -r '.container_memory // "4g"' "$path")
  AP_PIDS_LIMIT=$(jq -r '.container_pids_limit // 512' "$path")

  local field
  for field in AP_REPOS AP_GH_TOKEN AP_ANTHROPIC_MODE AP_ANTHROPIC_TOKEN; do
    if [ -z "${!field}" ]; then
      echo "aidd-autopilot: config missing required field for $field" >&2
      return 1
    fi
  done
  if [ "$AP_ANTHROPIC_MODE" != "oauth" ] && [ "$AP_ANTHROPIC_MODE" != "api_key" ]; then
    echo "aidd-autopilot: anthropic_auth_mode must be oauth or api_key" >&2
    return 1
  fi
  return 0
}
