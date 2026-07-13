load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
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

@test "ap_finish transitions label and writes FINALIZED" {
  ap_finish "aidd:done" "PR created"
  grep -q -- "--add-label aidd:done" "$MOCK_LOG"
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
}
