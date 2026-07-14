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
