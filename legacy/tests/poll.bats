load test_helper

setup() {
  setup_mock_bin
  export AP_HOME="$BATS_TEST_TMPDIR/aphome"
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":["o/r"],"image":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","github_token":"ghp_x","anthropic_auth_mode":"oauth","anthropic_token":"sk_x"}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  export AP_CONFIG="$BATS_TEST_TMPDIR/config.json"
  chmod_all() { chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"; }
}

@test "poll dispatches first aidd:run issue when idle" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:run"*) echo "12" ;;
  *"--label aidd:needs-info"*) : ;;
  *"--json labels"*) echo "aidd:run" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$1" in
  run) echo "cid-12" ;;
  inspect)
    if [[ "$*" == *".Config.Entrypoint"* ]]; then
      echo '["/opt/aidd-autopilot/legacy/pipeline/driver.sh"]'
    else
      echo "true"
    fi
    ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ -f "$AP_HOME/state/o_r__12.json" ]
}

@test "poll does not dispatch while a task is in flight" {
  mkdir -p "$AP_HOME/state"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:run"*) echo "12" ;;
  *"--json labels"*) echo "aidd:running" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$2" = "-f" ] || [ "$1" = "inspect" ] && echo "true"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  run grep -q "run -d" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "poll reaps crashed container as blocked" {
  mkdir -p "$AP_HOME/state" "$BATS_TEST_TMPDIR/l"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"'"$BATS_TEST_TMPDIR"'/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  *"--label"*) : ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "inspect" ] && echo "false"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
  grep -q "logs cid9" "$MOCK_LOG"
  grep -q "rm -f cid9" "$MOCK_LOG"
  [ "$(jq -r '.outcome' "$AP_HOME/history.jsonl")" = "crashed" ]
}

@test "poll reap records outcome, cost and duration for a finalized task" {
  mkdir -p "$AP_HOME/state" "$BATS_TEST_TMPDIR/l"
  echo "aidd:done" > "$BATS_TEST_TMPDIR/l/FINALIZED"
  echo '{"total_usd": 1.5}' > "$BATS_TEST_TMPDIR/l/usage.json"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"'"$BATS_TEST_TMPDIR"'/l",started_at:'"$(( $(date +%s) - 120 ))"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:done" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "inspect" ] && echo "false"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
  local rec
  rec=$(cat "$AP_HOME/history.jsonl")
  [ "$(jq -r '.repo' <<< "$rec")" = "o/r" ]
  [ "$(jq -r '.issue' <<< "$rec")" = "9" ]
  [ "$(jq -r '.outcome' <<< "$rec")" = "done" ]
  [ "$(jq -r '.total_usd' <<< "$rec")" = "1.5" ]
  [ "$(jq '.duration_sec >= 120' <<< "$rec")" = "true" ]
  perms=$(stat -f %Lp "$AP_HOME/history.jsonl" 2>/dev/null || stat -c %a "$AP_HOME/history.jsonl")
  [ "$perms" = "600" ]
}

@test "poll resumes needs-info issue with human reply" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:needs-info"*) echo "7" ;;
  *"--label aidd:run "*|*"--label aidd:run"*) : ;;
  *"authorAssociation"*) echo "OWNER" ;;
  *"--json comments"*) echo "here is my answer" ;;
  *"--json labels"*) echo "aidd:needs-info" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--add-label aidd:run" "$MOCK_LOG"
}

@test "poll keeps state file when gh is unreachable during reap" {
  mkdir -p "$AP_HOME/state"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
exit 1
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "inspect" ] && echo "false"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ -f "$AP_HOME/state/o_r__9.json" ]
  [ ! -f "$AP_HOME/history.jsonl" ]
  [[ "$output" == *"keeping state"* ]]
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  run grep -q -- "rm -f" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "poll survives gh failure during dispatch" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:needs-info"*) : ;;
  *"--label aidd:run"*) exit 1 ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  run grep -q "run -d" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "poll reap self-heals an issue wearing two state labels" {
  mkdir -p "$AP_HOME/state" "$BATS_TEST_TMPDIR/l"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"'"$BATS_TEST_TMPDIR"'/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) printf "aidd:running\naidd:needs-info\n" ;;
  *"--label"*) : ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "inspect" ] && echo "false"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--remove-label aidd:running" "$MOCK_LOG"
  grep -q -- "--remove-label aidd:needs-info" "$MOCK_LOG"
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
}

@test "poll takes over a lock whose owner is dead" {
  bash -c 'exit 0' & dead_pid=$!
  wait "$dead_pid" || true
  mkdir -p "$AP_HOME/poll.lock"
  echo "$dead_pid" > "$AP_HOME/poll.lock/pid"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--label aidd:needs-info" "$MOCK_LOG"
  [ ! -d "$AP_HOME/poll.lock" ]
}

@test "poll exits quietly while the lock owner is alive" {
  mkdir -p "$AP_HOME/poll.lock"
  echo $$ > "$AP_HOME/poll.lock/pid"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ ! -s "$MOCK_LOG" ]
  [ -d "$AP_HOME/poll.lock" ]
}

@test "poll takes over a pid-less lock only after it goes stale" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  # Fresh pid-less lock: must NOT be stolen.
  mkdir -p "$AP_HOME/poll.lock"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ ! -s "$MOCK_LOG" ]
  # Aged beyond 15 minutes: must be stolen.
  touch -t 202601010000 "$AP_HOME/poll.lock"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--label aidd:needs-info" "$MOCK_LOG"
}

@test "poll release does not remove a lock stolen from it mid-run" {
  # gh runs synchronously inside cmd_poll, so it can stand in for a
  # concurrent poller that steals the lock while this run is still in
  # flight (overwrites the pid file with a foreign pid). The EXIT trap
  # must then see it no longer owns the lock and leave it alone.
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo 424242 > "$AP_HOME/poll.lock/pid"
case "$*" in
  *"--label aidd:needs-info"*) : ;;
  *"--label aidd:run"*) : ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ -d "$AP_HOME/poll.lock" ]
  [ "$(cat "$AP_HOME/poll.lock/pid")" = "424242" ]
}

@test "poll kills and blocks a task past its wall-clock deadline" {
  mkdir -p "$AP_HOME/state" "$BATS_TEST_TMPDIR/l"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"'"$BATS_TEST_TMPDIR"'/l",started_at:1000}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  *"--label"*) : ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "inspect" ] && echo "true"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q "kill cid9" "$MOCK_LOG"
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  grep -q "issue comment 9" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
  [ "$(jq -r '.outcome' "$AP_HOME/history.jsonl")" = "timeout" ]
}
