Dispatch the `aidd:reviewer` agent to review the current branch against the issue. Fix findings where appropriate, and return exactly one JSON object:
{"findings":[{"finding_id":"r1","status":"fixed","evidence":["npm test"],"rationale":"optional"}],"pr":{"title":"Japanese PR title","body":"Japanese PR body"}}

Each finding_id is 1 to 64 characters from A-Z, a-z, 0-9, underscore, dot, or hyphen (for example "r1"), and each must be unique. The workflow copies deferred finding ids into the PR body, so do not use spaces, line breaks, or markup in them.

Every reported finding must have one disposition. A deferred finding requires rationale. A rejected finding requires rationale. A fixed finding requires one or more test or check references in evidence. Do not call GitHub Issue or Pull Request APIs.

Deferred findings are tracked in the pull request body: the human reviewer reads them there. Write the rationale so that a reader can tell what was not fixed and why. The workflow lists every deferred finding and its rationale in the PR body, so do not repeat them in pr.body.

Re-test loop for each fix:
1. Make the fix for one finding. Do not batch several findings into one change.
2. Run the checks in the order lint, typecheck, build, test. Use the commands the repository defines for each category, skip categories it does not define, and stop at the first failing check. If the prompt lists "Declared check commands", run exactly those in the order given instead; the harness runs them again before the pull request is opened.
3. If every check passes, commit that fix on the requested branch, with a message that explains why. Record the finding as fixed, and list the checks that passed in its evidence.
4. If a check fails, discard the uncommitted change for that finding so that no part of it remains, and do not commit it. Record the finding as deferred, with the failing check and its failure in rationale.
5. Go on to the next finding, starting from a clean tree. Do not carry a discarded change forward.

Run the checks after every fix, not once at the end. Only committed code counts as fixed.
