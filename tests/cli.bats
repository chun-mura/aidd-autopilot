load test_helper

setup() {
  setup_mock_bin
  export AP_HOME="$BATS_TEST_TMPDIR/aphome"
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":["o/r"],"github_token":"ghp_x","anthropic_auth_mode":"oauth","anthropic_token":"sk_x"}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  export AP_CONFIG="$BATS_TEST_TMPDIR/config.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:run" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "run" ] && echo "cid-run"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
}

@test "run transitions label, starts container, writes state" {
  run "$REPO_ROOT/bin/aidd-autopilot" run o/r 5
  [ "$status" -eq 0 ]
  grep -q -- "--add-label aidd:running" "$MOCK_LOG"
  grep -q "^run -d" "$MOCK_LOG" || grep -q " run -d " <(sed 's/^/ /' "$MOCK_LOG")
  [ -f "$AP_HOME/state/o_r__5.json" ]
}

@test "run --dry-run does not touch labels or state" {
  run "$REPO_ROOT/bin/aidd-autopilot" run o/r 5 --dry-run
  [ "$status" -eq 0 ]
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  [ ! -f "$AP_HOME/state/o_r__5.json" ]
  grep -q -- "run --rm" "$MOCK_LOG"
  run grep -q -- "run -d" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "init-repo creates all labels" {
  run "$REPO_ROOT/bin/aidd-autopilot" init-repo o/r
  [ "$status" -eq 0 ]
  [ "$(grep -c "label create" "$MOCK_LOG")" = "8" ]
}
