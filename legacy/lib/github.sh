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

# All aidd: state labels (size excluded), one per line. Unlike
# gh_state_label this propagates a failed label query, and it may return
# more than one line; gh_state_label keeps its single-value contract for
# callers like _reap_task.
_gh_state_labels_all() {
  local labels
  labels=$(_gh_labels "$1" "$2") || return 1
  echo "$labels" | grep '^aidd:' | grep -v '^aidd:size-' || true
}

gh_transition() {
  local repo="$1" num="$2" to="$3" current args=() label
  # Abort if we cannot read current labels: blindly adding would leave two
  # state labels on the issue. The caller retries on the next poll cycle.
  current=$(_gh_state_labels_all "$repo" "$num") || {
    echo "gh_transition: failed to read labels for $repo#$num" >&2
    return 1
  }
  while IFS= read -r label; do
    if [ -n "$label" ] && [ "$label" != "$to" ]; then
      args+=(--remove-label "$label")
    fi
  done <<< "$current"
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

_gh_last_comment_assoc() {
  gh issue view "$2" -R "$1" --json comments \
    --jq 'if (.comments | length) == 0 then "" else .comments[-1].authorAssociation end'
}

# Resume only on replies we trust: no agent marker, and the author must be
# OWNER/MEMBER/COLLABORATOR so drive-by comments cannot restart a task.
gh_last_comment_is_human() {
  local body assoc
  body=$(_gh_last_comment_body "$1" "$2")
  [ -n "$body" ] || return 1
  [[ "$body" != *"$AP_MARKER"* ]] || return 1
  assoc=$(_gh_last_comment_assoc "$1" "$2")
  case "$assoc" in
    OWNER|MEMBER|COLLABORATOR) return 0 ;;
    *) return 1 ;;
  esac
}

gh_question_rounds() {
  gh issue view "$2" -R "$1" --json comments \
    --jq "[.comments[] | select(.body | contains(\"aidd-autopilot:question\"))] | length"
}

gh_issue_context() {
  gh issue view "$2" -R "$1" --json title,body,comments \
    --jq '{title, body, comments: [.comments[] | {author: .author.login, body}]}'
}
