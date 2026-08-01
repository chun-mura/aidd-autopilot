# Host-side task state records. One JSON file per in-flight task.

state_dir() { echo "$AP_HOME/state"; }

state_path() {
  echo "$(state_dir)/$(echo "$1" | tr '/' '_')__$2.json"
}

state_write() {
  local repo="$1" num="$2" cid="$3" log_dir="$4" path tmp
  # State files name repos, issue numbers, and container ids; keep them
  # out of reach of other local users.
  mkdir -p "$(state_dir)"
  chmod 700 "$(state_dir)"
  path=$(state_path "$repo" "$num")
  # Write via temp + rename so a concurrent reader never sees a partial
  # record and a failed write leaves nothing behind.
  tmp="$path.tmp.$$"
  if ! jq -n --arg repo "$repo" --arg issue "$num" --arg cid "$cid" \
        --arg log_dir "$log_dir" --argjson now "$(date +%s)" \
    '{repo: $repo, issue: $issue, container_id: $cid, log_dir: $log_dir, started_at: $now}' \
    > "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  mv "$tmp" "$path"
}

state_get() { jq -r ".$2" "$1"; }

state_deadline_exceeded() {
  local started now
  started=$(state_get "$1" started_at)
  now=$(date +%s)
  [ $(( now - started )) -gt $(( AP_MAX_WALL_MIN * 60 )) ]
}

state_all() {
  [ -d "$(state_dir)" ] && find "$(state_dir)" -name '*.json' || true
}

history_path() { echo "$AP_HOME/history.jsonl"; }

# Append one terminal record per container run, read from the run's
# artifacts dir. A missing FINALIZED marker means the container never
# reached a terminal transition, so the caller supplies the outcome
# (crashed/timeout). Never fails: telemetry must not break reaping.
history_append() {
  local repo="$1" num="$2" log_dir="$3" started="$4" fallback="$5"
  local outcome cost now
  outcome=$(cat "$log_dir/FINALIZED" 2>/dev/null || echo "$fallback")
  outcome=${outcome#aidd:}
  cost=$(jq -r '.total_usd // 0' "$log_dir/usage.json" 2>/dev/null || echo 0)
  now=$(date +%s)
  # umask 077: records name repos and issue numbers, keep them owner-only.
  ( umask 077
    jq -nc --arg repo "$repo" --arg issue "$num" --arg outcome "$outcome" \
        --argjson cost "$cost" --argjson dur "$(( now - started ))" --argjson now "$now" \
      '{repo: $repo, issue: $issue, outcome: $outcome, total_usd: $cost,
        duration_sec: $dur, finished_at: $now}' \
      >> "$(history_path)"
  ) || true
}

# One-line aggregate of past runs; prints nothing when there is no history.
history_summary() {
  [ -s "$(history_path)" ] || return 0
  jq -rs '
    "history: \(length) runs  " +
    (group_by(.outcome) | map("\(.[0].outcome)=\(length)") | join(" ")) +
    "  total=$\((map(.total_usd) | add) * 100 | round / 100)" +
    "  avg=\((map(.duration_sec) | add) / length / 60 | round)m"
  ' "$(history_path)" 2>/dev/null || true
}
