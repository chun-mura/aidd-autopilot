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

  # Type-check before extraction: a string where a number is expected makes
  # later comparisons silently false (e.g. an unlimited budget).
  local type_errors
  type_errors=$(jq -r '
    def bad(name; cond): if cond then name else empty end;
    [ bad("repos"; (.repos | type) != "array"),
      bad("max_wall_clock_minutes"; ((.max_wall_clock_minutes // 120) | type) != "number"),
      bad("max_usd_per_task"; ((.max_usd_per_task // 10) | type) != "number"),
      bad("container_pids_limit"; ((.container_pids_limit // 512) | type) != "number"),
      bad("container_memory"; ((.container_memory // "4g") | type) != "string"),
      bad("egress_allowlist"; ((.egress_allowlist // []) | type) != "array")
    ] | join(", ")' "$path")
  if [ -n "$type_errors" ]; then
    echo "aidd-autopilot: config fields have wrong types: $type_errors" >&2
    return 1
  fi

  AP_REPOS=$(jq -r '.repos[]' "$path")
  AP_GH_TOKEN=$(jq -r '.github_token // empty' "$path")
  AP_ANTHROPIC_MODE=$(jq -r '.anthropic_auth_mode // empty' "$path")
  AP_ANTHROPIC_TOKEN=$(jq -r '.anthropic_token // empty' "$path")
  AP_RUNTIME=$(jq -r '.container_runtime // "docker"' "$path")
  AP_IMAGE=$(jq -r '.image // empty' "$path")
  AP_MAX_WALL_MIN=$(jq -r '.max_wall_clock_minutes // 120' "$path")
  AP_MAX_USD=$(jq -r '.max_usd_per_task // 10' "$path")
  AP_MEMORY=$(jq -r '.container_memory // "4g"' "$path")
  AP_PIDS_LIMIT=$(jq -r '.container_pids_limit // 512' "$path")
  AP_EGRESS=$(jq -r '.egress // "allowlist"' "$path")
  AP_PROXY_IMAGE=$(jq -r '.proxy_image // "aidd-autopilot-proxy:latest"' "$path")
  AP_EGRESS_EXTRA=$(jq -r '(.egress_allowlist // []) | join(" ")' "$path")

  local field
  for field in AP_REPOS AP_GH_TOKEN AP_ANTHROPIC_MODE AP_ANTHROPIC_TOKEN; do
    if [ -z "${!field}" ]; then
      echo "aidd-autopilot: config missing required field for $field" >&2
      return 1
    fi
  done
  if ! printf '%s' "$AP_IMAGE" | grep -Eq '^(sha256:[0-9a-f]{64}|[a-z0-9]+([._/-][a-z0-9]+)*(:[A-Za-z0-9_.-]+)?@sha256:[0-9a-f]{64})$'; then
    echo "aidd-autopilot: config must select an immutable legacy image ID or digest" >&2
    return 1
  fi
  if [ "$AP_ANTHROPIC_MODE" != "oauth" ] && [ "$AP_ANTHROPIC_MODE" != "api_key" ]; then
    echo "aidd-autopilot: anthropic_auth_mode must be oauth or api_key" >&2
    return 1
  fi
  if [ "$AP_EGRESS" != "allowlist" ] && [ "$AP_EGRESS" != "open" ]; then
    echo "aidd-autopilot: egress must be allowlist or open" >&2
    return 1
  fi
  return 0
}
