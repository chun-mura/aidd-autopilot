load test_helper

setup() {
  setup_mock_bin
  export AP_HOME="$BATS_TEST_TMPDIR/aphome"
  export AP_MAX_WALL_MIN=120
  source "$REPO_ROOT/lib/state.sh"
}

@test "state_write and state_get roundtrip" {
  state_write "o/r" 5 "cid123" "/tmp/logs/5"
  f=$(state_path "o/r" 5)
  [ "$(state_get "$f" container_id)" = "cid123" ]
  [ "$(state_get "$f" repo)" = "o/r" ]
  [ "$(state_get "$f" issue)" = "5" ]
}

@test "state_deadline_exceeded false for fresh task" {
  state_write "o/r" 5 "cid" "/tmp/l"
  run state_deadline_exceeded "$(state_path "o/r" 5)"
  [ "$status" -eq 1 ]
}

@test "state_deadline_exceeded true for old task" {
  state_write "o/r" 5 "cid" "/tmp/l"
  f=$(state_path "o/r" 5)
  jq '.started_at = 1000' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  state_deadline_exceeded "$f"
}

@test "state_write restricts the state dir to owner-only access" {
  state_write "o/r" 5 "cid" "/l"
  perms=$(stat -f %Lp "$AP_HOME/state" 2>/dev/null || stat -c %a "$AP_HOME/state")
  [ "$perms" = "700" ]
}

@test "state_write leaves no state file behind when the JSON write fails" {
  cat > "$MOCK_BIN/jq" <<'EOF'
#!/bin/bash
echo '{"partial":'
exit 1
EOF
  chmod +x "$MOCK_BIN/jq"
  run state_write "o/r" 5 "cid" "/l"
  [ "$status" -ne 0 ]
  [ ! -e "$(state_path "o/r" 5)" ]
  [ -z "$(find "$(state_dir)" -type f 2>/dev/null)" ]
}

@test "state_write overwrites an existing record" {
  state_write "o/r" 5 "cid-old" "/l"
  state_write "o/r" 5 "cid-new" "/l"
  [ "$(state_get "$(state_path "o/r" 5)" container_id)" = "cid-new" ]
}

@test "state_all lists state files" {
  state_write "o/r" 5 "c" "/l"
  state_write "o/r" 6 "c" "/l"
  [ "$(state_all | wc -l | tr -d ' ')" = "2" ]
}
