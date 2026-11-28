# Task 7 Cutover Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the modular controller cutover fail closed while preserving a verified, independently built legacy rollback path.

**Architecture:** Build modular and legacy runner images with distinct entrypoints and content-addressed configuration references. Add a deterministic four-fixture migration verifier that executes both images through Docker, compares their durable artifacts, and atomically issues an image-bound approval consumed by production ticks. Harden shadow artifact persistence, terminal cleanup reconciliation, and tick-lock ownership identity at their existing durability boundaries.

**Tech Stack:** TypeScript 5, Vitest, Bash/Bats, Docker CLI, Git, jq.

## Global Constraints

- Work only in `/Users/nakamurakohki/workspace/private_dev/aidd-ecosystem/aidd-autopilot/.worktrees/modular-autopilot-core`.
- Write every regression test first, run it against the old code, and confirm the expected RED before implementation.
- Legacy launches must validate the legacy driver entrypoint and must never invoke the modular `--request` entrypoint.
- Production `controller tick` must fail closed without an approval covering all four fixtures and the configured modular image.
- Shadow and verification runs must not mutate GitHub labels, branches, or pull requests.

---

### Task 1: Separate and align modular/legacy image outputs

**Files:**
- Create: `image/Dockerfile.legacy`
- Modify: `scripts/build-image.sh`
- Modify: `apps/controller/src/config.ts`
- Modify: `legacy/lib/config.sh`
- Modify: `legacy/lib/container.sh`
- Test: `packages/platform-docker/test/docker-launcher.test.ts`
- Test: `legacy/tests/config.bats`
- Test: `legacy/tests/container.bats`

**Interfaces:**
- Consumes: existing modular image build and Docker runtime abstraction.
- Produces: raw immutable `sha256:<64 hex>` modular/legacy config values, dedicated legacy tags, and legacy entrypoint validation.

- [ ] Add regressions proving `loadConfig` accepts the raw image ID emitted by the build, the build writes separate controller and legacy image IDs/tags, the default legacy image is dedicated, and a modular entrypoint is rejected before legacy launch.
- [ ] Run the focused Vitest/Bats commands and confirm each new assertion fails for the missing behavior.
- [ ] Add the legacy Dockerfile, dual-image build/config updates, raw image-ID validation, and fail-closed legacy entrypoint inspection.
- [ ] Re-run the focused commands and confirm GREEN.

### Task 2: Execute and gate four-fixture migration verification

**Files:**
- Create: `apps/controller/src/cutover-verifier.ts`
- Create: `fixtures/cutover/claude`
- Create: `fixtures/cutover/gh`
- Modify: `apps/controller/src/main.ts`
- Modify: `apps/controller/test/main.test.ts`
- Modify: `tests/e2e/controller-runner.test.ts`

**Interfaces:**
- Consumes: `ControllerConfig`, legacy config image, Docker, the real modular workflow bundle, legacy dry-run driver, and `compareArtifacts`.
- Produces: `verify-cutover` CLI and owner-only `cutover-approved.json` containing exactly `clear-s`, `ambiguous-s`, `design-blocked-m`, and `runner-crash`, bound to the configured modular and legacy image IDs.

- [ ] Add a process-level verifier regression whose fake Docker executable materializes controller and legacy artifacts for all four literal fixtures, plus mismatch/no-approval coverage.
- [ ] Run the focused e2e test and confirm RED because no verifier/gate exists.
- [ ] Implement isolated fixture repositories/artifacts, real Docker command construction for both entrypoints, comparison, and atomic approval publication only after all comparisons succeed.
- [ ] Add production-tick approval validation and confirm a missing, malformed, incomplete, or wrong-image approval blocks tick while `status`, `dry-run`, and `verify-cutover` remain available.
- [ ] Re-run focused controller/e2e tests and confirm GREEN.

### Task 3: Persist shadow abnormal predictions

**Files:**
- Modify: `apps/controller/src/main.ts`
- Modify: `apps/controller/test/main.test.ts`

**Interfaces:**
- Consumes: shadow `RunRecord` and `ShadowIssueSource` prediction.
- Produces: canonical `predicted-result.json` for result and result-less terminal/abnormal paths.

- [ ] Add a regression where shadow launch/collection ends blocked without a `RunResult` and assert a canonical owner-only prediction is written.
- [ ] Run the focused test and confirm RED because only stdout receives the non-result prediction.
- [ ] Centralize shadow projection/persistence and execute it on both normal and thrown paths when a request artifact exists.
- [ ] Re-run the focused test and confirm GREEN.

### Task 4: Reconcile terminal cleanup-pending runs

**Files:**
- Modify: `apps/controller/src/main.ts`
- Modify: `apps/controller/test/main.test.ts`

**Interfaces:**
- Consumes: durable `RunRecord.runner_cleanup_completed`.
- Produces: scheduler reconciliation of every cleanup-pending record, including terminal states, before new dispatch.

- [ ] Add a regression with terminal blocked/succeeded records whose cleanup flag is false and a terminal record whose cleanup is complete.
- [ ] Run the focused test and confirm RED because terminal pending records are skipped.
- [ ] Include cleanup-pending records in `reconcileBeforeTick` without re-publishing terminal effects.
- [ ] Re-run the focused test and confirm GREEN.

### Task 5: Make tick locks PID-reuse safe

**Files:**
- Modify: `apps/controller/src/main.ts`
- Modify: `apps/controller/test/main.test.ts`

**Interfaces:**
- Consumes: PID, process start identity, boot identity, lock creation time, and configured safe stale age.
- Produces: ownership records that distinguish a reused live PID and reclaim only proven-stale or safely aged unverifiable locks.

- [ ] Add regressions for a live reused PID with mismatched process identity and an unverifiable lock below/above the safe-age threshold.
- [ ] Run the focused test and confirm RED because liveness alone treats reused PIDs as current owners.
- [ ] Persist and compare process/boot identity, then apply the safe-age fallback only when identity cannot be verified.
- [ ] Re-run the focused test and confirm GREEN.

### Task 6: Documentation, deep review, and verification

**Files:**
- Modify: `README.md`
- Modify: `CLAUDE.md`
- Modify: `.superpowers/sdd/2026-07-31-modular-core-implementation/task-7-report.md`

**Interfaces:**
- Consumes: all five completed fixes.
- Produces: operator instructions, rollback image/config contract, cutover gate procedure, RED/GREEN evidence, and final sign-off.

- [ ] Update operator documentation and append the fix-round report with exact RED/GREEN evidence.
- [ ] Run `check` at deep depth with security, architecture, and adversarial passes; fix findings with new RED/GREEN cycles.
- [ ] Run fresh full verification: `npm test`, `npm run typecheck`, `npm run test:e2e`, `bats legacy/tests/*.bats`, controller/runner/workflow builds, shell syntax, plist lint, and diff checks.
- [ ] Commit implementation and report with the Task 7 fix-round hashes recorded.
