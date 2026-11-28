# Final Release Blockers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate the final authenticity, credential-isolation, prompt-trust, runtime, recovery, sizing, budget, and image-pinning release blockers.

**Architecture:** Docker starts a root-owned runner coordinator with a private `0700` tmpfs artifact root and spawns the model workflow as a distinct unprivileged UID. The model receives only a read-only request stream, a writable workspace, a model credential, and explicit Claude tool/cost limits; a host-side runner broker verifies and publishes only the requested branch, while the controller independently verifies the immutable result manifest before PR creation.

**Tech Stack:** TypeScript 5.7, Node.js 22, Vitest, Docker CLI, Git, Bash/launchd.

## Global Constraints

- Strict TDD: record each targeted RED before production changes.
- Work only in `.worktrees/modular-autopilot-core`; preserve existing commits and `.cutover-data/`.
- Production accepts only digest-pinned runner and proxy images and an absolute verified container runtime.
- The Claude/model process never receives a GitHub credential or artifact finalization capability.
- Blocked work is published by the runner-owned broker before workspace cleanup; broker failure retains the local workspace/container for recovery.

---

### Task 1: Trusted request sizing and prompt context

**Files:**
- Modify: `packages/contracts/src/schemas.ts`
- Modify: `packages/core/src/ports.ts`
- Modify: `packages/adapter-github/src/github-issue-source.ts`
- Modify: `packages/workflow-aidd/src/workflow.ts`
- Test: `packages/contracts/test/contracts.test.ts`
- Test: `packages/adapter-github/test/github-issue-source.test.ts`
- Test: `packages/workflow-aidd/test/workflow.test.ts`

**Interfaces:**
- Produces: optional `TaskRef.size: "S" | "M" | "L"`, copied into `RunRequest.task.size`; trusted comments only; the override selects the design path regardless of model triage size.

- [ ] Add failing tests for label parsing/conflicts, untrusted comment exclusion, request schema, and size-enforced phase selection.
- [ ] Run the three targeted test files and record the exact failures.
- [ ] Implement the minimal schema, adapter trust filter, delimited prompt context, and size selection.
- [ ] Re-run the targeted tests to green.

### Task 2: Pre-invocation Claude budget and explicit permissions

**Files:**
- Modify: `packages/workflow-aidd/src/model-executor.ts`
- Modify: `packages/workflow-aidd/src/claude-executor.ts`
- Modify: `packages/workflow-aidd/src/workflow.ts`
- Test: `packages/workflow-aidd/test/claude-executor.test.ts`
- Test: `packages/workflow-aidd/test/workflow.test.ts`

**Interfaces:**
- Produces: `ModelExecutor.execute({ ..., maxBudgetUsd })`; Claude invocation includes `--max-budget-usd`, `--permission-mode acceptEdits`, explicit allowed/disallowed tools, and no call when remaining budget is zero.

- [ ] Add failing behavior tests for zero budget, remaining-budget propagation, and exact spawned CLI arguments.
- [ ] Run targeted workflow tests and record RED.
- [ ] Implement the preflight gate and Claude flags.
- [ ] Re-run targeted tests to green.

### Task 3: Runner-owned artifact permission boundary

**Files:**
- Modify: `packages/runner/src/runner.ts`
- Modify: `packages/runner/src/cli.ts`
- Modify: `packages/platform-docker/src/docker-launcher.ts`
- Modify: `image/Dockerfile`
- Test: `packages/runner/test/runner.test.ts`
- Test: `packages/platform-docker/test/docker-launcher.test.ts`

**Interfaces:**
- Produces: runner artifact-root override plus workflow UID/GID; Docker uses root runner, read-only request bind, root-only tmpfs output, and no host artifact bind.

- [ ] Add failing tests proving the spawned workflow uses a distinct UID/GID and Docker mount/credential arguments enforce the boundary.
- [ ] Run runner/platform tests and record RED.
- [ ] Implement root-owned output and nonprivileged workflow spawning.
- [ ] Re-run targeted tests to green.

### Task 4: Exit-status rejection and authenticated artifact collection

**Files:**
- Create: `packages/core/src/file-run-artifacts.ts`
- Modify: `packages/core/src/ports.ts`
- Modify: `packages/core/src/controller.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `apps/controller/src/main.ts`
- Modify: `packages/platform-docker/src/docker-launcher.ts`
- Test: `packages/core/test/controller.test.ts`
- Test: `packages/core/test/file-run-artifacts.test.ts`
- Test: `packages/platform-docker/test/docker-launcher.test.ts`

**Interfaces:**
- Produces: `FileRunArtifacts.readResult(runId)` requires result→manifest filename/digest consistency and verifies every manifest entry; controller reads this verified result after collection; Docker rejects any nonzero container exit before artifact publication.

- [ ] Add failing tests for missing/tampered manifests, forged collected JSON, no-clobber publication, and nonzero wait status.
- [ ] Run targeted tests and record RED.
- [ ] Implement staged Docker copy, immutable publication, and controller re-read/verification.
- [ ] Re-run targeted tests to green.

### Task 5: Token-free model and exact-refspec broker with blocked-WIP preservation

**Files:**
- Modify: `packages/workflow-aidd/src/workspace-verifier.ts`
- Modify: `packages/workflow-aidd/src/git-workspace-verifier.ts`
- Modify: `packages/workflow-aidd/src/workflow.ts`
- Modify: `packages/platform-docker/src/docker-launcher.ts`
- Modify: `apps/controller/src/main.ts`
- Test: `packages/workflow-aidd/test/workflow.test.ts`
- Test: `packages/platform-docker/test/docker-launcher.test.ts`

**Interfaces:**
- Produces: host `GitBranchBroker` verifies origin/current branch/HEAD, stores dirty blocked WIP as a broker-owned recovery patch, and pushes only `refs/heads/<requested>:refs/heads/<requested>` from a fresh bare repository using a host-only credential environment.

- [ ] Add failing tests proving workflow never pushes, container lacks GitHub tokens, success uses only exact refspec, and blocked WIP is preserved before cleanup eligibility without executing model-owned hooks.
- [ ] Run targeted tests and record RED.
- [ ] Implement broker publication and remove workflow push authority.
- [ ] Re-run targeted tests to green.

### Task 6: Absolute runtime and immutable proxy release gate

**Files:**
- Modify: `apps/controller/src/config.ts`
- Modify: `scripts/build-image.sh`
- Modify: `scripts/install-launchd.sh`
- Modify: `README.md`
- Test: `apps/controller/test/main.test.ts`
- Test: `packages/platform-docker/test/docker-launcher.test.ts`

**Interfaces:**
- Produces: canonical absolute executable `containerRuntime`; digest-only `proxyImage`; image build records both immutable IDs.

- [ ] Add failing tests for relative/symlinked/non-executable runtime and mutable proxy tag rejection.
- [ ] Run controller/platform tests and record RED.
- [ ] Implement validation, build output/config updates, and launchd-safe documentation.
- [ ] Re-run targeted tests to green.

### Task 7: Verification and release-blocker report

**Files:**
- Create: `docs/verification/2026-08-02-final-release-blockers.md`
- Modify: `README.md`

**Interfaces:**
- Produces: exact RED/GREEN/full-suite evidence, security boundary description, and explicit external limitation.

- [ ] Run `npm test`, `npm run typecheck`, shell syntax, plist lint, and Docker/build checks where available.
- [ ] Run the `check` deep review and correct safe findings.
- [ ] Record exact evidence and external limitations in the verification report.
- [ ] Commit the coherent release-blocker fix.
