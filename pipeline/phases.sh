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
phase_design()        { echo "phase_design: not implemented" >&2; return 1; }
phase_implement()     { echo "phase_implement: not implemented" >&2; return 1; }
phase_verify()        { echo "phase_verify: not implemented" >&2; return 1; }
phase_review_and_pr() { echo "phase_review_and_pr: not implemented" >&2; return 1; }
