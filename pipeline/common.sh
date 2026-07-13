# Shared helpers for pipeline phases running inside the container.
# Requires lib/github.sh to be sourced first.

ART="${ART:-/work/artifacts}"
AP_WORKDIR="${AP_WORKDIR:-/work/repo}"

ap_log() {
  printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$1" | tee -a "$ART/driver.log" >&2
}

# Run one headless claude session for a phase. Prompt gets a context header
# so every phase knows the repo, issue, and branch without templating.
ap_claude() {
  local phase="$1" prompt_file="$2" max_turns="${3:-80}"
  local out="$ART/$phase.claude.json"
  ap_log "phase $phase: starting claude session"
  {
    printf 'Repository: %s\nIssue: #%s\nBranch: aidd/issue-%s\nArtifacts dir: %s\n\n' \
      "$AP_REPO" "$AP_ISSUE" "$AP_ISSUE" "$ART"
    cat "$prompt_file"
  } | (cd "$AP_WORKDIR" && claude -p \
        --dangerously-skip-permissions \
        --output-format json \
        --max-turns "$max_turns") > "$out"

  local cost total
  cost=$(jq -r '.total_cost_usd // 0' "$out")
  total=$(jq -r '.total_usd // 0' "$ART/usage.json" 2>/dev/null || echo 0)
  total=$(jq -n --argjson a "$total" --argjson b "$cost" '$a + $b')
  jq -n --argjson t "$total" '{total_usd: ($t + 0)}' > "$ART/usage.json"
  ap_log "phase $phase: done (cost=\$$cost, total=\$$total)"

  if [ "$(jq -n --argjson t "$total" --argjson m "$AP_MAX_USD" '$t > $m')" = "true" ]; then
    ap_log "budget exceeded: \$$total > \$$AP_MAX_USD"
    return 42
  fi
}

# Terminal transition: label + comment + FINALIZED marker. The watcher treats
# an exited container without FINALIZED-driven label change as a crash.
ap_finish() {
  local label="$1" body="$2" kind="${3:-}"
  gh_transition "$AP_REPO" "$AP_ISSUE" "$label"
  gh_comment "$AP_REPO" "$AP_ISSUE" "$body" "$kind"
  echo "$label" > "$ART/FINALIZED"
}
