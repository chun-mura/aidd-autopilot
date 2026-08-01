# Task 5 Report: Move the aidd workflow into a workflow package

## Status

DONE

Base HEAD: `98738b6206579257158faec92e27f0132e7dc175` (`feat/modular-autopilot-core`).

Implementation commit: `b8d19760a88f4f974a1502081b0774748c68c1b1` (`feat: move aidd pipeline into workflow package`).

## Files changed

- `package.json` — includes the workflow package in the root typecheck command.
- `packages/workflow-aidd/package.json`, `tsconfig.json` — package metadata, executable build, and strict typechecking.
- `packages/workflow-aidd/src/workflow.ts`, `cli.ts`, `index.ts` — redacted-request JSON Lines process entrypoint and bounded phase orchestration.
- `packages/workflow-aidd/src/claude-executor.ts` — Claude Code process executor and typed authentication/rate-limit errors.
- `packages/workflow-aidd/src/review-disposition.ts` — structured finding disposition validation.
- `packages/workflow-aidd/assets/prompts/*.md` — artifact-path-free structured-output prompts.
- `packages/workflow-aidd/test/workflow.test.ts`, `review-disposition.test.ts` — workflow limits, needs-info, PR metadata, and disposition tests.

## TDD RED evidence

1. `npm test -- --run packages/workflow-aidd/test/workflow.test.ts` failed before implementation with `Failed to load url ../src/index.js ... Does the file exist?`; no workflow package entrypoint existed.
2. The same focused command failed after adding the duplicate-disposition regression: expected `blocked` with `invalid_review_artifact`, received `succeeded` and both duplicate `r1` findings.
3. The same focused command failed after aligning the needs-info contract: expected `artifacts.questions` to be `["確認事項"]`, received `確認事項`.

Each failure was corrected with the minimum corresponding implementation change before rerunning the suite.

## Verification

- `npm test -- --run packages/workflow-aidd/test` — passed: 2 files, 10 tests.
- `npm run typecheck` — passed, including contracts/core/runner/workflow-aidd.
- `npm run build --prefix packages/workflow-aidd` — passed; produced ignored `dist/cli.js`.
- `npm test -- --run` — passed: 8 files, 78 tests.
- `git diff --check` — passed.
- A redacted request piped to `node packages/workflow-aidd/dist/cli.js` produced two parseable JSON Lines (event then blocked result when `claude` was unavailable), with no non-protocol stdout.

## Self-review

Review depth: deep (new process boundary and 12 changed files). Scope is on target: all changes create or wire the workflow package.

- Confirmed workflow code imports neither GitHub APIs nor artifact finalization/writing code; it only reads packaged prompts, calls `ModelExecutor`, and returns event/result values.
- Confirmed `needs_info` questions are serialized as the JSON array required by `Controller.parseQuestions`.
- Confirmed all requested limits live in TypeScript: three design reviews, two design fixes, and three verification attempts.
- Confirmed the child CLI reads a request without `workspace.artifact_dir` and writes only version 1 JSON Lines to stdout.
- Confirmed review findings have unique IDs and validate fixed/deferred/rejected evidence requirements.

No unresolved high-confidence finding remains. Security/architecture subagent review was attempted but unavailable because the agent-thread limit was reached; the checks above were performed sequentially in this task session.

## Concerns

The installed npm 6 executable warns that Node.js 22 is unsupported. All focused/full tests, typecheck, and build completed successfully despite that environment warning.
