load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo '{"status":"approved","doc_path":"docs/design/x.md"}' > "$ART/design_result.json"
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

@test "phase_design succeeds when review approved" {
  phase_design
  [ "$(jq -r '.status' "$ART/design_result.json")" = "approved" ]
}

@test "phase_design fails when review rejected" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo '{"status":"rejected","doc_path":"docs/design/x.md","reason":"broken"}' > "$ART/design_result.json"
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
  run phase_design
  [ "$status" -ne 0 ]
}
