load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

# claude mock: emits results from a queue file, one JSON status per line.
# Each invocation pops the first line from the queue and writes
# verify_result.json with that status. The queue path is baked directly
# into the generated script via heredoc expansion at creation time, so no
# runtime placeholder substitution is needed.
install_claude_queue() {
  local queue="$BATS_TEST_TMPDIR/queue"
  printf '%s\n' "$@" > "$queue"
  cat > "$MOCK_BIN/claude" <<EOF
#!/bin/bash
status=\$(head -1 "$queue")
sed -i '' 1d "$queue" 2>/dev/null || sed -i 1d "$queue"
echo "{\"status\":\"\$status\",\"details\":\"d\"}" > "\$ART/verify_result.json"
echo '{"result":"ok","total_cost_usd":0.1}'
EOF
  chmod +x "$MOCK_BIN/claude"
}

@test "phase_verify passes on first green run" {
  install_claude_queue pass
  phase_verify
  [ "$(jq -r '.status' "$ART/verify_result.json")" = "pass" ]
}

@test "phase_verify retries then passes" {
  install_claude_queue fail pass
  phase_verify
  [ "$(jq -r '.status' "$ART/verify_result.json")" = "pass" ]
}

@test "phase_verify gives up after 3 attempts" {
  install_claude_queue fail fail fail
  run phase_verify
  [ "$status" -ne 0 ]
}
