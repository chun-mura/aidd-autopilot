Dispatch the `aidd:reviewer` agent to review the current branch against the issue. Fix findings where appropriate, run checks, commit fixes on the requested branch, and return exactly one JSON object:
{"findings":[{"finding_id":"r1","status":"fixed","evidence":["npm test"],"rationale":"optional"}],"pr":{"title":"Japanese PR title","body":"Japanese PR body"}}

Every reported finding must have one disposition. A deferred finding requires rationale and tracking_url. A rejected finding requires rationale. A fixed finding requires one or more test or check references in evidence. Do not call GitHub Issue or Pull Request APIs.
