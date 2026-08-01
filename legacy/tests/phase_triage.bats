load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json title,body,comments"*) echo '{"title":"t","body":"b","comments":[]}' ;;
esac
EOF
  # claude mock writes triage.json like the real session would.
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo '{"ambiguous":false,"questions":[],"size":"S","summary":"ok"}' > "$ART/triage.json"
echo '{"result":"done","total_cost_usd":0.1}'
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/claude"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

@test "phase_triage saves issue context and validates triage.json" {
  phase_triage
  [ -f "$ART/issue.json" ]
  [ "$(jq -r '.size' "$ART/triage.json")" = "S" ]
}

@test "phase_triage fails on invalid triage.json" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo 'not json' > "$ART/triage.json"
echo '{"result":"bad","total_cost_usd":0.1}'
EOF
  chmod +x "$MOCK_BIN/claude"
  run phase_triage
  [ "$status" -ne 0 ]
}
