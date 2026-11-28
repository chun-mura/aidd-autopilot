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

## Fix Round 1 (review findings)

### Status

DONE

Base: `3cabb790b4e8485bbe7db79393ab6693993574e1`. Fix commit: `7cc02c9d857c30b85a67e9825982aea9b62fb706` (`fix: harden aidd workflow ports and workspace checks`).

### Changes

- Moved `ModelExecutor`, `ModelExecution`, and its `authentication | rate_limit | execution` discriminated failure contract into a model-neutral port. `workflow.ts` imports only that port; `ClaudeCodeExecutor` now conforms by returning typed failures instead of concrete Claude error classes.
- Added a workflow-facing `WorkspaceVerifier` port and a CLI-composed `GitWorkspaceVerifier`. The workflow checks the requested branch before every model phase and requires the exact requested branch, clean worktree, and remote branch at the local HEAD before returning success.
- Required a safe repository-relative design-document path and workspace-port verification that the file exists and is committed before design review, and again after each design fix.
- Restored the migrated quality gates in packaged prompts: `aidd:design-doc`, `aidd:design-review`, `superpowers:test-driven-development`, `aidd:test-perspectives`, and `aidd:reviewer`.
- Added semantic artifact validation: ambiguous triage needs a non-empty question, and a passing verification needs a non-empty check.

### TDD RED evidence

`npm test -- --run packages/workflow-aidd/test/workflow.test.ts` initially failed 4 new regressions:

1. Empty ambiguous-triage questions returned `needs_info` instead of `blocked` / `invalid_triage_artifact`.
2. A passing verification with `checks: []` reached an unexpected later phase and surfaced `model_execution_failed` instead of `invalid_verify_1_artifact`.
3. A design document rejected by the workspace verifier still entered later execution and surfaced `model_execution_failed` instead of `design_document_unverified`.
4. A dirty, unpushed requested branch returned `succeeded` instead of `blocked` / `workspace_not_ready`.

### Verification

- `npm test -- --run packages/workflow-aidd/test` — passed: 2 files, 16 tests.
- `npm run typecheck` — passed.
- `npm run build --prefix packages/workflow-aidd` — passed.
- `npm test -- --run` — passed: 8 files, 84 tests.
- `git diff --check` — passed.

### Self-review and concerns

- Confirmed `workflow.ts` has no import of `claude-executor.ts`, GitHub client, or artifact-finalization implementation; concrete Claude/Git integrations are composed only by `cli.ts`.
- Confirmed remote readiness compares the remote requested-branch HEAD to local `HEAD`, not merely remote branch existence; design verification rejects an uncommitted/staged document path.
- Confirmed the workflow never calls GitHub Issue/PR APIs and emits only protocol data through its process entrypoint.
- No unresolved high-confidence finding remains. The npm 6 / Node.js 22 warning remains environmental only.

## Fix Round 3 (symlink re-review)

### Status

DONE

Base: `ee55d8adb02e6e97ca984512ece3adf6de816e7f`. Fix commit: `619098b2dfec87614bd84193cdfc5b4b43633920` (`fix: reject symlinked workflow design documents`).

### Changes

- `GitWorkspaceVerifier` now performs `lstat` on the requested design-document path before canonicalization and rejects every symbolic link outright. It continues to require a canonical regular file within the canonical repository root.
- Added coverage that a normal committed regular document passes and that a committed in-repository symlink to an uncommitted target is rejected. The existing directory and external-symlink regressions remain covered.

### TDD RED evidence

`npm test -- --run packages/workflow-aidd/test/git-workspace-verifier.test.ts` failed the new regression before implementation: a committed `docs/design/link.md` symlink pointing to uncommitted `docs/design/uncommitted.md` returned `true` (`expected true to be false`). The same focused run also demonstrated that the normal committed `docs/design/committed.md` regular file remains accepted.

### Verification

- Focused command above — passed: 1 file, 4 tests.
- `npm run typecheck` — passed.
- `npm run build --prefix packages/workflow-aidd` — passed.
- `npm test -- --run` — passed: 9 files, 90 tests.
- `git diff --check` — passed.

### Self-review and concerns

- Confirmed `lstat` rejects the Git-validated link itself before `realpath` can follow it to a mutable target; regular in-repository documents still pass.
- No model/workspace port, JSON Lines protocol, or GitHub API boundary changed.
- No unresolved high-confidence finding remains. The npm 6 / Node.js 22 warning remains environmental only.

## Fix Round 2 (scoped re-review)

### Status

DONE

Base: `cbecce1e21953e0cb2f244d030899a774882643a`. Fix commit: `e8799e0f318e43c457226ec92d19db356502d3b0` (`fix: validate workflow text and design documents`).

### Changes

- Semantic validation now requires `trim().length > 0` for an ambiguous triage question and for at least one check in a passing verification artifact.
- `GitWorkspaceVerifier` now canonicalizes the repository root and design-document path, requires the resolved target to remain beneath that root, and requires it to be a regular file. This rejects committed directories and symlinks that resolve outside the repository before the workflow can enter design review.

### TDD RED evidence

`npm test -- --run packages/workflow-aidd/test/workflow.test.ts packages/workflow-aidd/test/git-workspace-verifier.test.ts` failed four new regressions before implementation:

1. Whitespace-only ambiguous question returned `needs_info` rather than `blocked` / `invalid_triage_artifact`.
2. Whitespace-only passing check advanced to an unexpected later phase and surfaced `model_execution_failed` rather than `invalid_verify_1_artifact`.
3. A committed `docs/design` directory was accepted as a design document (`expected true to be false`).
4. A committed `docs/design/external.md` symlink to an outside file was accepted (`expected true to be false`).

### Verification

- Focused command above — passed: 2 files, 15 tests.
- `npm run typecheck` — passed.
- `npm run build --prefix packages/workflow-aidd` — passed.
- `npm test -- --run` — passed: 9 files, 88 tests.
- `git diff --check` — passed.

### Self-review and concerns

- Confirmed regular-file checking follows a symlink only to its canonical target and rejects targets outside the canonical Git root; no GitHub API or model/workspace port boundary changed.
- Confirmed semantic checks apply only where required: ambiguous questions and passing checks, while non-passing verification attempts may still report no checks.
- No unresolved high-confidence finding remains. The npm 6 / Node.js 22 warning remains environmental only.

## Fix Round 4 (Git mode re-review)

### Status

DONE

Base: `ae922b2b3075c20caedc23b5b367b9c4cd724e08`. Fix commit: `eade4b126c003b3f917fe60472a5935e2abf2f4e` (`fix: validate committed design document modes`).

### Changes

- `GitWorkspaceVerifier` now reads the exact design-document entry from both the committed `HEAD` tree and the index with literal Git pathspecs, and accepts only modes `100644` and `100755`.
- The existing clean-path, `lstat`, canonical containment, and regular-file checks remain in place. A `120000` Git symlink is therefore rejected even when `core.symlinks=false` materializes it as a normal filesystem file.
- Added a real-Git regression that commits a symlink, configures `core.symlinks=false`, checks it out as a clean regular file, and verifies rejection. The existing committed regular-document acceptance test remains green.

### TDD RED evidence

`npm test -- --run packages/workflow-aidd/test/git-workspace-verifier.test.ts` failed the new regression before implementation: the clean `core.symlinks=false` checkout returned `true` (`expected true to be false`). The test independently confirmed that the checked-out path was not a filesystem symlink and that Git reported a clean worktree.

### Verification

- Focused command above — passed: 1 file, 5 tests.
- `npm test -- --run packages/workflow-aidd/test` — passed: 3 files, 23 tests.
- `npm test -- --run` — passed: 9 files, 91 tests.
- `npm run typecheck` — passed. Its first run exposed an indexed-access narrowing error in the new parser; the value-presence guard was added and the command then passed.
- `npm run build --prefix packages/workflow-aidd` — passed.
- `git diff --check` and `git diff --cached --check` — passed.

### Self-review and concerns

- Review depth was quick: two implementation files, scope on target, no hard stops, and no specialist review required.
- Confirmed both `HEAD` and index must contain exactly one allowed regular-file mode, while path status must remain clean; mode `120000`, directories, absent entries, and ambiguous output fail closed.
- Confirmed normal committed in-repository documents remain accepted and no workflow protocol, model port, or GitHub API boundary changed.
- No unresolved high-confidence finding remains. The npm 6 / Node.js 22 warning remains environmental only.
