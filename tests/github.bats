load test_helper

setup() {
  setup_mock_bin
  source "$REPO_ROOT/lib/github.sh"
}

# Install a gh mock whose case body is passed as $1.
install_gh_mock() {
  cat > "$MOCK_BIN/gh" <<EOF
#!/bin/bash
echo "\$*" >> "\$MOCK_LOG"
case "\$*" in
$1
esac
EOF
  chmod +x "$MOCK_BIN/gh"
}

@test "gh_transition removes current state label and adds new one" {
  install_gh_mock '
  "issue view 5 -R o/r --json labels --jq .labels[].name") printf "aidd:running\naidd:size-M\n" ;;
  *) exit 0 ;;'
  gh_transition "o/r" 5 "aidd:blocked"
  grep -q -- "--remove-label aidd:running --add-label aidd:blocked" "$MOCK_LOG"
}

@test "gh_comment appends marker" {
  install_gh_mock '
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
  *) exit 0 ;;'
  gh_comment "o/r" 5 "hello"
  grep -q "<!-- aidd-autopilot -->" "$BATS_TEST_TMPDIR/body.txt"
}

@test "gh_last_comment_is_human detects human reply" {
  install_gh_mock '
  "issue view 5 -R o/r --json comments"*) echo "a human reply" ;;
  *) exit 0 ;;'
  gh_last_comment_is_human "o/r" 5
}

@test "gh_last_comment_is_human rejects agent comment" {
  install_gh_mock '
  "issue view 5 -R o/r --json comments"*) echo "question <!-- aidd-autopilot -->" ;;
  *) exit 0 ;;'
  run gh_last_comment_is_human "o/r" 5
  [ "$status" -eq 1 ]
}

@test "gh_size_label extracts size" {
  install_gh_mock '
  "issue view 7 -R o/r --json labels --jq .labels[].name") printf "aidd:run\naidd:size-L\n" ;;
  *) exit 0 ;;'
  [ "$(gh_size_label "o/r" 7)" = "L" ]
}
