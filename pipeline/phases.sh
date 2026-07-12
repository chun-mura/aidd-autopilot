# Pipeline phase implementations. Sourced by driver.sh.

AP_PIPE="${AP_PIPE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"

phase_triage() {
  gh_issue_context "$AP_REPO" "$AP_ISSUE" > "$ART/issue.json"
  ap_claude triage "$AP_PIPE/prompts/triage.md" 40
  jq -e '(.ambiguous | type) == "boolean"
         and (.questions | type) == "array"
         and (.size | IN("S","M","L"))
         and (.summary | type) == "string"' "$ART/triage.json" > /dev/null \
    || { ap_log "triage.json failed schema validation"; return 1; }
}
phase_design() {
  ap_claude design "$AP_PIPE/prompts/design.md" 120
  jq -e '.status == "approved"' "$ART/design_result.json" > /dev/null \
    || { ap_log "design was not approved: $(jq -r '.reason // "no reason"' "$ART/design_result.json")"; return 1; }
}
phase_implement() {
  ap_claude implement "$AP_PIPE/prompts/implement.md" 200
}

phase_verify() {
  local attempt
  for attempt in 1 2 3; do
    ap_claude "verify-$attempt" "$AP_PIPE/prompts/verify.md" 120
    if jq -e '.status == "pass"' "$ART/verify_result.json" > /dev/null; then
      return 0
    fi
    ap_log "verify attempt $attempt failed: $(jq -r '.details' "$ART/verify_result.json")"
  done
  return 1
}
phase_review_and_pr() { echo "phase_review_and_pr: not implemented" >&2; return 1; }
