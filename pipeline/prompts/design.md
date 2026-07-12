You are the design phase. The task is described in `issue.json` and
`triage.json` in the artifacts dir.

1. Use the Skill tool to run `aidd:design-doc` for this task. Save the design
   under `docs/design/` in the repository as that command specifies.
2. Use the Skill tool to run `aidd:design-review` on the produced design.
3. If the review finds critical issues, fix the design and re-run the review.
   You may re-review at most 2 times (3 review runs total).
4. Commit the design doc to the current branch.
5. Write `design_result.json` in the artifacts dir:
   {"status": "approved" | "rejected", "doc_path": "<repo-relative path>"}
   Use "approved" only if the final review passed without critical findings.
   If rejected, include "reason": "<why, in Japanese>".
