load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_DRY_RUN=0
  export AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  # Stub out clone: pre-create a git repo the driver will treat as cloned.
  git init -q "$AP_WORKDIR" && (cd "$AP_WORKDIR" && git commit -q --allow-empty -m init)
  export AP_SKIP_CLONE=1
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  *"--json comments"*) echo "" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
}

run_driver() {
  run bash "$REPO_ROOT/pipeline/driver.sh"
}

@test "ambiguous triage posts questions and finalizes needs-info" {
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() {
  echo '{"ambiguous":true,"questions":["Q1?","Q2?"],"size":"M","summary":"s"}' > "$ART/triage.json"
}
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:needs-info" ]
  grep -q -- "--add-label aidd:needs-info" "$MOCK_LOG"
}

@test "clear small task runs implement/verify/pr and finalizes done" {
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_design() { echo "design should not run for S" >> "$ART/calls"; return 1; }
phase_implement() { echo implement >> "$ART/calls"; }
phase_verify() { echo verify >> "$ART/calls"; }
phase_review_and_pr() { echo pr >> "$ART/calls"; ap_finish "aidd:done" "PR: url"; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
  run grep -q design "$ART/calls"
  [ "$status" -ne 0 ]
  grep -q implement "$ART/calls"
}

@test "phase failure finalizes blocked via trap" {
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_implement() { return 1; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
}

@test "dry run executes every phase and records the prediction without remote mutations" {
  export AP_DRY_RUN=1
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"M","summary":"dry"}' > "$ART/triage.json"; }
phase_design() { echo design >> "$ART/calls"; }
phase_implement() { echo implement >> "$ART/calls"; }
phase_verify() { echo verify >> "$ART/calls"; }
phase_review_and_pr() { echo review >> "$ART/calls"; ap_finish "aidd:done" "predicted"; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 0 ]
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  run grep -q "issue comment" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
  [ "$(cat "$ART/calls")" = $'design\nimplement\nverify\nreview' ]
}

@test "design rejection reason reaches the blocked comment" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"M","summary":"s"}' > "$ART/triage.json"; }
phase_design() {
  echo '{"status":"rejected","doc_path":"docs/design/x.md","reason":"重大指摘が解消しませんでした"}' > "$ART/design_result.json"
  return 1
}
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
  grep -q "重大指摘が解消しませんでした" "$BATS_TEST_TMPDIR/body.txt"
}

@test "budget exceeded exit 42 reports the budget message" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_implement() { return 42; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 42 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
  grep -q "トークン予算" "$BATS_TEST_TMPDIR/body.txt"
}

@test "rate limit exit 43 reports the rate-limit message" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_implement() { return 43; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 43 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
  grep -q "レート上限" "$BATS_TEST_TMPDIR/body.txt"
}

@test "auth exit 44 reports the auth message" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_implement() { return 44; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 44 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
  grep -q "認証エラー" "$BATS_TEST_TMPDIR/body.txt"
}

@test "claude nonzero exit finalizes blocked through the real phases" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
exit 3
EOF
  chmod +x "$MOCK_BIN/claude"
  run_driver
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
}

@test "driver exits early with a clear error when artifacts dir is unwritable" {
  chmod 555 "$ART"
  run_driver
  chmod 755 "$ART"
  [ "$status" -eq 1 ]
  [[ "$output" == *"not writable"* ]]
}
