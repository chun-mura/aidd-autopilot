Verify the current branch and fix failures when possible. Use the Skill tool to run `aidd:test-perspectives` against the branch diff and add important missing tests. Return exactly:
{"status":"pass","details":"Japanese check summary","checks":["npm test"]}

Run the checks in this order: lint, typecheck, build, test. For each category, use the command the repository defines for it (package.json scripts, Makefile, or the equivalent). Skip a category the repository does not define, and do not list it in checks. If the run request declares check commands, run exactly those in the order given instead.

Stop at the first failing check. Do not run the checks after it. If you can fix its cause, fix it, commit the fix, and run the checks again from the start. If the failure remains, return "fail", list the checks that ran in checks, and name the failing check and its failure in details.

Use "pass" only when every check that ran passed and at least one check ran. Never report a check as passed when you did not run it.
