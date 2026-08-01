load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10
  export AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  git init -q "$AP_WORKDIR" && (cd "$AP_WORKDIR" && git commit -q --allow-empty -m init && git checkout -q -b aidd/issue-5)
  echo '{"ambiguous":false,"questions":[],"size":"S","summary":"要約"}' > "$ART/triage.json"
  echo '- 変更点A' > "$ART/summary.md"
  echo '{"status":"pass","details":"tests green"}' > "$ART/verify_result.json"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo '{"status":"approved","notes":"問題なし"}' > "$ART/review_verdict.json"
echo '{"result":"ok","total_cost_usd":0.1}'
EOF
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  "pr create"*) cat > "$BATS_TEST_TMPDIR/prbody.txt"; echo "https://github.com/o/r/pull/99" ;;
  *"--json labels"*) echo "aidd:running" ;;
esac
EOF
  cat > "$MOCK_BIN/git" <<'EOF'
#!/bin/bash
echo "git $*" >> "$MOCK_LOG"
command -v /usr/bin/git > /dev/null && case "$1" in push) exit 0 ;; *) exec /usr/bin/git "$@" ;; esac
EOF
  chmod +x "$MOCK_BIN/claude" "$MOCK_BIN/gh" "$MOCK_BIN/git"
  # The earlier `git init`/`git checkout` calls above ran before the git mock
  # existed, so bash's command hash table cached the real git's path. Without
  # clearing it, later `git` calls in the test would bypass PATH and hit the
  # real binary instead of the mock.
  hash -r
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

@test "phase_review_and_pr pushes, creates PR with issue link, finalizes done" {
  phase_review_and_pr
  grep -q "git push" "$MOCK_LOG"
  grep -q "pr create" "$MOCK_LOG"
  grep -q "Closes #5" "$BATS_TEST_TMPDIR/prbody.txt"
  grep -q "tests green" "$BATS_TEST_TMPDIR/prbody.txt"
  cmp "$BATS_TEST_TMPDIR/prbody.txt" "$ART/pr_body.md"
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
}

@test "phase_review_and_pr fails before push when summary.md is missing" {
  rm -f "$ART/summary.md"
  run phase_review_and_pr
  [ "$status" -ne 0 ]
  run grep -q "git push" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  run grep -q "pr create" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}
