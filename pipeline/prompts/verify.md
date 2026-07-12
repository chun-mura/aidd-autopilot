You are the verification phase. Verify the work on the current branch.

1. Discover how this project runs its checks (look for package.json scripts,
   Makefile, CI config) and run the test suite, linter, and build if present.
2. Use the Skill tool to run `aidd:test-perspectives` against the diff of this
   branch, and add any missing important test cases it reveals.
3. If anything fails, fix it and re-run until green or you conclude you
   cannot fix it.
4. Write `verify_result.json` in the artifacts dir:
   {"status": "pass" | "fail", "details": "<what was run and the outcome, in Japanese>"}
   Overwrite it if it already exists. "pass" requires every check you ran to
   be green.
