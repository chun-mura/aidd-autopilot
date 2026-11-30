Classify the risk of the current branch for the human reviewer. This phase is read-only: do not modify files, do not commit, and do not call GitHub Issue or Pull Request APIs.

Inspect the change with `git diff <Base commit>...HEAD` (the base commit is given above). Judge semantically whether the change touches any of the HIGH_RISK_AREAS above, which come from aidd autonomous-review. Judge also whether a changed path matches one of the "Repository high-risk path patterns"; the workflow checks those patterns itself as well, so do not report the change as low risk to avoid them.

Return exactly one JSON object:
{"level":"high","reasons":["Japanese reason naming the area and the file"],"checklist":["Japanese point a human reviewer should check"]}

- level: "high" when the change touches any high-risk area or pattern, otherwise "low". When unsure, use "high".
- reasons: 1 to 10 items, each one line of at most 300 characters. Say which area applies and to which file, or why none applies.
- checklist: 1 to 10 items, each one line of at most 200 characters: concrete things the human reviewer should confirm in this pull request.

This classification only routes human review. It never approves or merges the pull request, so do not write approval language.
