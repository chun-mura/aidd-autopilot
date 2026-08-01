load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  export AP_RATE_LIMIT_SLEEP_SEC=0
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo '{"result":"ok","total_cost_usd":'"${MOCK_COST:-0.5}"'}'
EOF
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in *"--json labels"*) echo "aidd:running" ;; esac
EOF
  chmod +x "$MOCK_BIN/claude" "$MOCK_BIN/gh"
  echo "test prompt" > "$BATS_TEST_TMPDIR/p.md"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
}

claude_call_count() {
  # Each mock claude invocation logs one args line; ignore gh lines.
  grep -c -- '--dangerously-skip-permissions' "$MOCK_LOG" || true
}

@test "ap_claude saves raw json and accumulates cost" {
  ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ -f "$ART/triage.claude.json" ]
  [ "$(jq -r '.total_usd' "$ART/usage.json")" = "0.5" ]
  ap_claude design "$BATS_TEST_TMPDIR/p.md"
  [ "$(jq -r '.total_usd' "$ART/usage.json")" = "1" ]
}

@test "ap_claude fails with 42 when budget exceeded" {
  export MOCK_COST=11
  run ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ "$status" -eq 42 ]
}

@test "ap_claude passes skip-permissions and max-turns" {
  ap_claude triage "$BATS_TEST_TMPDIR/p.md" 30
  grep -q -- "--dangerously-skip-permissions" "$MOCK_LOG"
  grep -q -- "--max-turns 30" "$MOCK_LOG"
}

@test "legacy shadow removes the GitHub credential from model execution" {
  export AP_DRY_RUN=1 GH_TOKEN="runner-secret"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
[ -z "${GH_TOKEN:-}" ] || { echo "GH_TOKEN leaked" >&2; exit 1; }
echo '{"result":"ok","total_cost_usd":0}'
EOF
  chmod +x "$MOCK_BIN/claude"

  ap_claude triage "$BATS_TEST_TMPDIR/p.md"
}

@test "ap_finish transitions label and writes FINALIZED" {
  ap_finish "aidd:done" "PR created"
  grep -q -- "--add-label aidd:done" "$MOCK_LOG"
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
}

@test "ap_classify_claude_failure detects rate_limit and auth; auth wins" {
  echo '{"result":"rate_limit_error","is_error":true}' > "$ART/out.json"
  echo "HTTP 429" > "$ART/err.txt"
  [ "$(ap_classify_claude_failure "$ART/out.json" "$ART/err.txt")" = "rate_limit" ]

  echo '{"result":"authentication_error","is_error":true}' > "$ART/out.json"
  echo "" > "$ART/err.txt"
  [ "$(ap_classify_claude_failure "$ART/out.json" "$ART/err.txt")" = "auth" ]

  echo '{"result":"rate_limit and authentication_error","is_error":true}' > "$ART/out.json"
  [ "$(ap_classify_claude_failure "$ART/out.json" "$ART/err.txt")" = "auth" ]

  echo '{"result":"boom","is_error":true}' > "$ART/out.json"
  echo "segfault" > "$ART/err.txt"
  [ "$(ap_classify_claude_failure "$ART/out.json" "$ART/err.txt")" = "other" ]
}

@test "ap_claude retries once on rate_limit then succeeds" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
n=$(grep -c -- '--dangerously-skip-permissions' "$MOCK_LOG" || true)
if [ "$n" -eq 1 ]; then
  echo '{"result":"rate_limit_error","is_error":true,"total_cost_usd":0.1}'
  exit 1
fi
echo '{"result":"ok","total_cost_usd":0.5}'
EOF
  chmod +x "$MOCK_BIN/claude"
  ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ "$(claude_call_count)" -eq 2 ]
  [ -f "$ART/triage.claude.json.attempt1" ]
  [ "$(jq -r '.total_usd' "$ART/usage.json")" = "0.6" ]
}

@test "ap_claude returns 43 when rate_limit persists after one retry" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo "API Error: rate_limit_error (429)" >&2
exit 1
EOF
  chmod +x "$MOCK_BIN/claude"
  run ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ "$status" -eq 43 ]
  [ "$(claude_call_count)" -eq 2 ]
}

@test "ap_claude returns 44 on auth without retry" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo '{"result":"authentication_error","is_error":true,"total_cost_usd":0}' 
exit 1
EOF
  chmod +x "$MOCK_BIN/claude"
  run ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ "$status" -eq 44 ]
  [ "$(claude_call_count)" -eq 1 ]
}

@test "ap_claude does not retry generic nonzero exit" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo "something exploded" >&2
exit 3
EOF
  chmod +x "$MOCK_BIN/claude"
  run ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ "$status" -eq 3 ]
  [ "$(claude_call_count)" -eq 1 ]
}
