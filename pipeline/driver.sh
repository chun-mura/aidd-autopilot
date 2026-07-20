#!/bin/bash
# Container entrypoint: run one issue through the pipeline.
set -Eeuo pipefail

AP_PIPE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$AP_PIPE/../lib/github.sh" 2>/dev/null || source "$AP_PIPE/../../lib/github.sh"
source "$AP_PIPE/common.sh"
source "${AP_PHASES_OVERRIDE:-$AP_PIPE/phases.sh}"

BRANCH="aidd/issue-$AP_ISSUE"

finalize_blocked_on_error() {
  local code=$?
  [ -f "$ART/FINALIZED" ] && exit "$code"
  ap_log "driver failed (exit $code); finalizing as blocked" || true
  if [ -d "$AP_WORKDIR/.git" ] && (cd "$AP_WORKDIR" && [ -n "$(git log origin/HEAD..HEAD 2>/dev/null || true)" ]); then
    (cd "$AP_WORKDIR" && git push -u origin "$BRANCH" 2>/dev/null) || true
  fi
  local reason="パイプラインが異常終了しました (exit $code)。"
  if [ "$code" -eq 42 ]; then
    reason="トークン予算 (\$$AP_MAX_USD) を超過したため停止しました。"
  elif [ "$code" -eq 43 ]; then
    reason="レート上限のため再試行 (1回) しましたが復旧しませんでした。時間を置いて \`aidd:run\` で再投入してください。"
  elif [ "$code" -eq 44 ]; then
    reason="Anthropic 認証エラーのため停止しました (自動再試行はしていません)。\`~/.aidd-autopilot/config.json\` の anthropic_token / anthropic_auth_mode を確認してください。"
  elif [ "$(jq -r '.status' "$ART/design_result.json" 2>/dev/null)" = "rejected" ]; then
    reason="設計レビューで却下されました: $(jq -r '.reason // "詳細不明"' "$ART/design_result.json")"
  fi
  ap_finish "aidd:blocked" "$reason

進捗はブランチ \`$BRANCH\` とアーティファクト (usage.json / driver.log) を確認してください。" || true
  exit "$code"
}
trap finalize_blocked_on_error ERR

clone_and_branch() {
  [ "${AP_SKIP_CLONE:-0}" = "1" ] && { cd "$AP_WORKDIR"; return; }
  gh auth setup-git
  gh repo clone "$AP_REPO" "$AP_WORKDIR" -- --quiet
  cd "$AP_WORKDIR"
  git config user.name "aidd-autopilot"
  git config user.email "aidd-autopilot@users.noreply.github.com"
  if git ls-remote --exit-code --heads origin "$BRANCH" > /dev/null 2>&1; then
    git checkout "$BRANCH"
  else
    git checkout -b "$BRANCH"
  fi
}

main() {
  # Fail fast with a readable message when the bind mount is not writable
  # (UID/GID mismatch on Linux hosts). The watcher reaps this as a crash.
  mkdir -p "$ART" 2>/dev/null || true
  if ! { : > "$ART/.write-check"; } 2>/dev/null; then
    echo "driver: artifacts dir not writable: $ART (bind-mount ownership mismatch?)" >&2
    exit 1
  fi
  rm -f "$ART/.write-check"
  ap_log "task start: $AP_REPO#$AP_ISSUE"
  clone_and_branch

  phase_triage
  jq -e '.ambiguous != null and .size != null' "$ART/triage.json" > /dev/null

  local ambiguous size summary
  ambiguous=$(jq -r '.ambiguous' "$ART/triage.json")
  summary=$(jq -r '.summary' "$ART/triage.json")

  if [ "${AP_DRY_RUN:-0}" = "1" ]; then
    gh_comment "$AP_REPO" "$AP_ISSUE" "[dry-run] triage 結果:
- 規模: $(jq -r '.size' "$ART/triage.json")
- 曖昧: $ambiguous
- 要約: $summary"
    echo "dry-run" > "$ART/FINALIZED"
    return
  fi

  if [ "$ambiguous" = "true" ]; then
    if [ "$(gh_question_rounds "$AP_REPO" "$AP_ISSUE")" -ge 2 ]; then
      ap_finish "aidd:blocked" "質問を2往復しても要件が確定しませんでした。対話で要件を固めてから \`aidd:run\` で再投入してください。"
      return
    fi
    local questions
    questions=$(jq -r '.questions[] | "- " + .' "$ART/triage.json")
    ap_finish "aidd:needs-info" "着手前に確認したい点があります。回答コメントを頂ければ自動で再開します。

$questions" "question"
    return
  fi

  local size
  size=$(gh_size_label "$AP_REPO" "$AP_ISSUE")
  [ -z "$size" ] && size=$(jq -r '.size' "$ART/triage.json")
  ap_log "size: $size"

  if [ "$size" != "S" ]; then
    phase_design
  fi
  phase_implement
  phase_verify
  phase_review_and_pr
}

main
