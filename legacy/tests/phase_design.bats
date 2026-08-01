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

# Mock claude that dispatches on the step marker it reads from the prompt
# on stdin. Reviews numbered strictly below CRITICAL_UNTIL report critical.
install_claude_mock() {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
input=$(cat)
if echo "$input" | grep -q "generation step"; then
  echo generate >> "$ART/calls"
  if [ -z "${SKIP_DOC_FILE:-}" ]; then
    mkdir -p docs/design && touch docs/design/x.md
  fi
  echo "{\"doc_path\":${DOC_PATH_OVERRIDE:-\"docs/design/x.md\"}}" > "$ART/design_doc.json"
elif echo "$input" | grep -q "review step"; then
  n=$(( $(cat "$ART/review_count" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$ART/review_count"
  echo review >> "$ART/calls"
  if [ "$n" -lt "${CRITICAL_UNTIL:-0}" ]; then
    echo '{"critical":true,"findings":["f"]}' > "$ART/design_review.json"
  else
    echo '{"critical":false,"findings":[]}' > "$ART/design_review.json"
  fi
elif echo "$input" | grep -q "fix step"; then
  echo fix >> "$ART/calls"
fi
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
}

@test "phase_design approves when the first review is clean" {
  install_claude_mock
  export CRITICAL_UNTIL=0
  phase_design
  [ "$(jq -r '.status' "$ART/design_result.json")" = "approved" ]
  [ "$(jq -r '.doc_path' "$ART/design_result.json")" = "docs/design/x.md" ]
  [ -f "$ART/design_review_1.json" ]
  run grep -q fix "$ART/calls"
  [ "$status" -ne 0 ]
}

@test "phase_design fixes and re-reviews until clean" {
  install_claude_mock
  export CRITICAL_UNTIL=3
  phase_design
  [ "$(jq -r '.status' "$ART/design_result.json")" = "approved" ]
  [ "$(grep -c review "$ART/calls")" = "3" ]
  [ "$(grep -c fix "$ART/calls")" = "2" ]
  [ -f "$ART/design_review_3.json" ]
}

@test "phase_design rejects after two fix rounds" {
  install_claude_mock
  export CRITICAL_UNTIL=99
  run phase_design
  [ "$status" -ne 0 ]
  [ "$(jq -r '.status' "$ART/design_result.json")" = "rejected" ]
  jq -e '.reason' "$ART/design_result.json" > /dev/null
  [ "$(grep -c review "$ART/calls")" = "3" ]
  [ "$(grep -c fix "$ART/calls")" = "2" ]
}

@test "phase_design fails when doc_path points to a missing file" {
  install_claude_mock
  export SKIP_DOC_FILE=1
  export CRITICAL_UNTIL=0
  run phase_design
  [ "$status" -ne 0 ]
  grep -q "doc_path" "$ART/driver.log"
}

@test "phase_design fails when doc_path is empty" {
  install_claude_mock
  export DOC_PATH_OVERRIDE='""'
  export CRITICAL_UNTIL=0
  run phase_design
  [ "$status" -ne 0 ]
}

@test "phase_design fails when the review artifact is malformed" {
  install_claude_mock
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
input=$(cat)
if echo "$input" | grep -q "generation step"; then
  echo '{"doc_path":"docs/design/x.md"}' > "$ART/design_doc.json"
elif echo "$input" | grep -q "review step"; then
  echo '{"wrong":"schema"}' > "$ART/design_review.json"
fi
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
  run phase_design
  [ "$status" -ne 0 ]
}
