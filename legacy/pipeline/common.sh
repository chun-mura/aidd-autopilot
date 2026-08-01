# Shared helpers for pipeline phases running inside the container.
# Requires lib/github.sh to be sourced first.

ART="${ART:-/work/artifacts}"
AP_WORKDIR="${AP_WORKDIR:-/work/repo}"
AP_RATE_LIMIT_SLEEP_SEC="${AP_RATE_LIMIT_SLEEP_SEC:-60}"

ap_log() {
  printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$1" | tee -a "$ART/driver.log" >&2
}

# Classify a failed (or is_error) claude run from stdout JSON + stderr.
# Allowlist only — ambiguous "error" strings are "other" (no retry).
# Auth wins over rate_limit when both match (safer: no retry).
# Prints one of: auth | rate_limit | other
ap_classify_claude_failure() {
  local out="$1" err="$2" haystack=""
  haystack=$(
    {
      [ -f "$out" ] && cat "$out" 2>/dev/null
      [ -f "$err" ] && cat "$err" 2>/dev/null
    } | tr '\n' ' '
  )
  if printf '%s' "$haystack" | grep -Eiq \
       'authentication_error|authentication|unauthorized|(^|[^0-9])401([^0-9]|$)|invalid[^[:alnum:]]*api[^[:alnum:]]*key|oauth[^[:alnum:]]*token|CLAUDE_CODE_OAUTH'; then
    echo auth
    return
  fi
  if printf '%s' "$haystack" | grep -Eiq \
       'rate_limit|rate[[:space:]]+limit|(^|[^0-9])429([^0-9]|$)|overloaded_error|overloaded'; then
    echo rate_limit
    return
  fi
  echo other
}

# Add .total_cost_usd from a claude JSON file into usage.json. Missing/invalid → 0.
ap_accumulate_cost() {
  local out="$1" phase="${2:-}" cost total
  cost=$(jq -r '.total_cost_usd // 0' "$out" 2>/dev/null || echo 0)
  case "$cost" in
    ''|*[!0-9.]* ) cost=0 ;;
  esac
  total=$(jq -r '.total_usd // 0' "$ART/usage.json" 2>/dev/null || echo 0)
  total=$(jq -n --argjson a "$total" --argjson b "$cost" '$a + $b')
  jq -n --argjson t "$total" '{total_usd: ($t + 0)}' > "$ART/usage.json"
  if [ -n "$phase" ]; then
    ap_log "phase $phase: cost=\$$cost, total=\$$total"
  fi
  if [ "$(jq -n --argjson t "$total" --argjson m "$AP_MAX_USD" '$t > $m')" = "true" ]; then
    ap_log "budget exceeded: \$$total > \$$AP_MAX_USD"
    return 42
  fi
  return 0
}

# Run one headless claude session for a phase. Prompt gets a context header
# so every phase knows the repo, issue, and branch without templating.
# Rate-limit failures sleep once (AP_RATE_LIMIT_SLEEP_SEC) and retry; auth
# returns 44 immediately; exhausted rate-limit returns 43.
ap_claude() {
  local phase="$1" prompt_file="$2" max_turns="${3:-80}"
  local out="$ART/$phase.claude.json" err="$ART/$phase.claude.err"
  local attempt=1 rc=0 kind=""
  local -a model_env=()
  [ "${AP_DRY_RUN:-0}" = "1" ] && model_env=(env -u GH_TOKEN)

  while true; do
    ap_log "phase $phase: starting claude session (attempt $attempt)"
    set +e
    {
      printf 'Repository: %s\nIssue: #%s\nBranch: aidd/issue-%s\nArtifacts dir: %s\n\n' \
        "$AP_REPO" "$AP_ISSUE" "$AP_ISSUE" "$ART"
      cat "$prompt_file"
    } | (cd "$AP_WORKDIR" && "${model_env[@]}" claude -p \
          --dangerously-skip-permissions \
          --output-format json \
          --max-turns "$max_turns") > "$out" 2> "$err"
    rc=$?
    set -e

    if [ "$rc" -eq 0 ] && ! jq -e '.is_error == true' "$out" >/dev/null 2>&1; then
      ap_accumulate_cost "$out" "$phase"
      return $?
    fi

    kind=$(ap_classify_claude_failure "$out" "$err")
    ap_accumulate_cost "$out" "$phase" || {
      local acc_rc=$?
      [ "$acc_rc" -eq 42 ] && return 42
    }

    if [ "$kind" = "rate_limit" ] && [ "$attempt" -eq 1 ]; then
      ap_log "phase $phase: rate limited; sleeping ${AP_RATE_LIMIT_SLEEP_SEC}s then retrying once"
      cp -f "$out" "$out.attempt1" 2>/dev/null || true
      cp -f "$err" "$err.attempt1" 2>/dev/null || true
      sleep "$AP_RATE_LIMIT_SLEEP_SEC"
      attempt=2
      continue
    fi
    if [ "$kind" = "rate_limit" ]; then
      return 43
    fi
    if [ "$kind" = "auth" ]; then
      return 44
    fi
    if [ "$rc" -ne 0 ]; then
      return "$rc"
    fi
    return 1
  done
}

# Terminal transition: label + comment + FINALIZED marker. The watcher treats
# an exited container without FINALIZED-driven label change as a crash.
ap_finish() {
  local label="$1" body="$2" kind="${3:-}"
  if [ "${AP_DRY_RUN:-0}" = "1" ]; then
    echo "$label" > "$ART/FINALIZED"
    return
  fi
  gh_transition "$AP_REPO" "$AP_ISSUE" "$label"
  gh_comment "$AP_REPO" "$AP_ISSUE" "$body" "$kind"
  echo "$label" > "$ART/FINALIZED"
}
