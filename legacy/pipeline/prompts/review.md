You are the self-review phase. The original task is in `issue.json` in the
artifacts dir.

1. Dispatch the `aidd:reviewer` agent to check the deliverable on this branch
   against the issue requirements (and the design doc if `design_result.json`
   exists in the artifacts dir).
2. If the reviewer finds real problems, fix them, re-run the project's tests,
   and commit the fixes.
3. Write `review_verdict.json` in the artifacts dir:
   {"status": "approved" | "fixed" | "concerns",
    "notes": "<reviewer findings and what you did about them, in Japanese>"}
   Use "concerns" only for issues you could not fix; they will be surfaced in
   the PR body for the human reviewer.
