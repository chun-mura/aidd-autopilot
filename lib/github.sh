# gh CLI wrappers. Caller must export GH_TOKEN.
# Every agent-authored comment carries AP_MARKER so we can tell agent
# comments from human replies without a bot account.

AP_MARKER='<!-- aidd-autopilot -->'
AP_Q_MARKER='<!-- aidd-autopilot:question -->'

gh_issues_with_label() {
  gh issue list -R "$1" --label "$2" --state open --json number --jq '.[].number'
}

_gh_labels() {
  gh issue view "$2" -R "$1" --json labels --jq '.labels[].name'
}

gh_state_label() {
  _gh_labels "$1" "$2" | grep '^aidd:' | grep -v '^aidd:size-' | head -1 || true
}

gh_size_label() {
  _gh_labels "$1" "$2" | sed -n 's/^aidd:size-//p' | head -1 || true
}

gh_transition() {
  local repo="$1" num="$2" to="$3" current args=()
  current=$(gh_state_label "$repo" "$num")
  [ -n "$current" ] && [ "$current" != "$to" ] && args+=(--remove-label "$current")
  args+=(--add-label "$to")
  gh issue edit "$num" -R "$repo" "${args[@]}"
}

gh_comment() {
  local repo="$1" num="$2" body="$3" kind="${4:-}"
  local suffix="$AP_MARKER"
  [ "$kind" = "question" ] && suffix="$AP_MARKER $AP_Q_MARKER"
  printf '%s\n\n%s\n' "$body" "$suffix" \
    | gh issue comment "$num" -R "$repo" --body-file -
}

_gh_last_comment_body() {
  gh issue view "$2" -R "$1" --json comments \
    --jq 'if (.comments | length) == 0 then "" else .comments[-1].body end'
}

gh_last_comment_is_human() {
  local body
  body=$(_gh_last_comment_body "$1" "$2")
  [ -n "$body" ] && [[ "$body" != *"$AP_MARKER"* ]]
}

gh_question_rounds() {
  gh issue view "$2" -R "$1" --json comments \
    --jq "[.comments[] | select(.body | contains(\"aidd-autopilot:question\"))] | length"
}

gh_issue_context() {
  gh issue view "$2" -R "$1" --json title,body,comments \
    --jq '{title, body, comments: [.comments[] | {author: .author.login, body}]}'
}
