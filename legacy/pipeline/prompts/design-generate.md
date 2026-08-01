You are the design phase (generation step). The task is described in
`issue.json` and `triage.json` in the artifacts dir.

1. Use the Skill tool to run `aidd:design-doc` for this task. Save the
   design under `docs/design/` in the repository as that command specifies.
2. Commit the design doc to the current branch.
3. Write `design_doc.json` in the artifacts dir:
   {"doc_path": "<repo-relative path to the design doc>"}

Do not run a design review; the driver schedules review sessions.
