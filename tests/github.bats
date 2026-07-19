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

# Install a gh mock that evaluates the --jq filter (last argument) with
# real jq against a fixture, so tests exercise the actual filter strings.
install_gh_jq_mock() {
  echo "$1" > "$BATS_TEST_TMPDIR/issue.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
jq -r "${@: -1}" "$BATS_TEST_TMPDIR/issue.json"
EOF
  chmod +x "$MOCK_BIN/gh"
}

@test "gh_question_rounds counts only question-marked comments" {
  install_gh_jq_mock '{"comments":[
    {"body":"q1 <!-- aidd-autopilot --> <!-- aidd-autopilot:question -->"},
    {"body":"a human answer"},
    {"body":"q2 <!-- aidd-autopilot --> <!-- aidd-autopilot:question -->"}]}'
  [ "$(gh_question_rounds "o/r" 5)" = "2" ]
}

@test "gh_question_rounds returns 0 when there are no comments" {
  install_gh_jq_mock '{"comments":[]}'
  [ "$(gh_question_rounds "o/r" 5)" = "0" ]
}

@test "gh_issue_context returns title, body, and flattened comments" {
  install_gh_jq_mock '{"title":"t","body":"b","comments":[
    {"author":{"login":"alice"},"body":"hi","extra":"dropped"}]}'
  gh_issue_context "o/r" 5 | jq -e '
    .title == "t" and .body == "b"
    and .comments == [{"author":"alice","body":"hi"}]' > /dev/null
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

@test "gh_last_comment_is_human detects trusted human reply" {
  install_gh_mock '
  *"authorAssociation"*) echo "OWNER" ;;
  "issue view 5 -R o/r --json comments"*) echo "a human reply" ;;
  *) exit 0 ;;'
  gh_last_comment_is_human "o/r" 5
}

@test "gh_last_comment_is_human rejects untrusted association" {
  install_gh_mock '
  *"authorAssociation"*) echo "NONE" ;;
  "issue view 5 -R o/r --json comments"*) echo "a human reply" ;;
  *) exit 0 ;;'
  run gh_last_comment_is_human "o/r" 5
  [ "$status" -ne 0 ]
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

@test "gh_transition removes all state labels when two are present" {
  install_gh_mock '
  "issue view 5 -R o/r --json labels --jq .labels[].name") printf "aidd:running\naidd:needs-info\naidd:size-M\n" ;;
  *) exit 0 ;;'
  gh_transition "o/r" 5 "aidd:blocked"
  grep -q -- "--remove-label aidd:running" "$MOCK_LOG"
  grep -q -- "--remove-label aidd:needs-info" "$MOCK_LOG"
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  run grep -q -- "--remove-label aidd:size-M" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "gh_transition does not re-remove the target label" {
  install_gh_mock '
  "issue view 5 -R o/r --json labels --jq .labels[].name") printf "aidd:running\naidd:blocked\n" ;;
  *) exit 0 ;;'
  gh_transition "o/r" 5 "aidd:blocked"
  run grep -q -- "--remove-label aidd:blocked" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
}

@test "gh_transition aborts without editing when label query fails" {
  install_gh_mock '
  "issue view"*) exit 1 ;;
  *) exit 0 ;;'
  run gh_transition "o/r" 5 "aidd:blocked"
  [ "$status" -ne 0 ]
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}
