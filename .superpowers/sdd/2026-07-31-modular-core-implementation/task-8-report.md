# Task 8 Report: Modular-only production migration

## Status

COMPLETE WITH ACCEPTED OPERATIONAL RISK.

Base commit: `421d1c6` (`fix: isolate cutover fixture commits from host hooks`).
Migration commit: the commit containing this report.

The user explicitly authorized deletion of the rollback implementation and its Bats coverage
despite skipping the private-repository clear-S and ambiguous-S smoke runs. That authority is
recorded in `docs/verification/2026-07-31-modular-core-cutover.md`; skipped checks are not
represented as passes.

## Completed migration

- Removed the complete rollback source/test tree and its dedicated Dockerfile.
- Removed the root rollback command, alternate configuration environment, dual-image build and
  configuration updates, migration comparison command, four-fixture verifier command, approval
  file dispatch gate, and migration-only fixtures/tests.
- Kept one production implementation: the TypeScript controller, modular Docker runner, and
  launchd `tick` route.
- Kept production release configuration gates: immutable runner image, owner-only absolute audit
  directory, separate credentials, workspace verification, and allowlisted egress. Restart
  reconciliation still occurs before the egress dispatch gate.
- Updated README, CLAUDE.md, design spec, build behavior, and regression coverage to reflect the
  modular-only operational model.

The untracked `.cutover-data/` directory was preserved byte-for-byte as local verification
evidence and was neither deleted nor committed.

## TDD evidence

The migration-completion regression was added before deletion. Its RED run had two failures:

1. the removed root command still exited 0;
2. current operator documentation still routed to removed commands.

After deletion and documentation routing changes, the focused suite passed 53/53 tests. The
regression also checks that the removed source directory and dedicated Dockerfile do not exist.
The image-build regression proves that no alternate image is built or tagged.

During final typechecking, four shared shadow-projection references failed because the migration
comparison type had also served the current dry-run projection. The shared responsibility was
separated into `ShadowProjection`; existing dry-run prediction tests and the full typecheck then
passed.

## Retained verification evidence

The real Docker approval at `.cutover-data/cutover-approved.json` records:

- verification time `2026-08-02T05:18:29.713Z`;
- runner image `sha256:a1ecd3892c6968f67436e6b3538ccc152c9c5f9224b348bbed706522670fb02f`;
- comparison image `sha256:8091d2af2a7c7ca2baec579bd5c6693acaf212456676d4fbb7882dc95f4640d5`;
- fixture suite `sha256:b93b7a8c26888905a9bf2e687dd795f6258551f08975fd7551fb879e71e144b4`;
- equal results for `clear-s`, `ambiguous-s`, `design-blocked-m`, and `runner-crash`.

This evidence proves the local Docker comparison only. It does not prove actual private GitHub
permissions, branch rules, label transitions, PR creation, question comments, or live model and
network behavior.

## Final verification

- `npm test` — PASS, 15 files / 185 tests.
- `npm run typecheck` — PASS for all packages and controller.
- `npm run test:e2e` — PASS, 1 file / 4 tests.
- `npm --prefix apps/controller run build` — PASS, 364.4 kB bundle.
- shell syntax for the root launcher, image builder, and launchd installer — PASS.
- launchd plist lint — PASS.
- `git diff --check` — PASS.

The installed npm executable warns that it does not officially support Node.js 22.22.2; every
verified command above exited 0. Its workspace build syntax incorrectly resolves to the root
package, so the verified package-local `--prefix` command is now documented.

## Review

Review depth: Deep (45 files and approximately 4,000 deleted lines).

- Scope: on target; all modified/deleted files implement the Task 8 release gate, migration
  cleanup, single-path routing, documentation, or verification.
- Security: no new credential exposure, injection path, or authorization bypass found. Removing
  the one-time comparison approval gate is the authorized cutover; the persistent production
  configuration and trust-boundary gates remain.
- Architecture: migration-only APIs and tests were removed together; no remaining caller or
  alternate launcher was found.
- Adversarial pass: invoking the removed command fails closed, stale local approval files are no
  longer consumed, build output cannot produce the removed image, and restart reconciliation
  remains available before dispatch gating.
- Hard stops: none outstanding.

## Remaining concern and recommendation

Private-repository production readiness remains unproven because the two live smoke checks were
explicitly skipped. Before unattended polling, supervise one clear-S and one ambiguous-S canary,
verify active pull-request protection, resulting labels and external URLs, and recompute both
artifact manifest hashes. Archive a redacted canary record plus the local Docker evidence outside
the worktree. Rollback now requires a reviewed revert of the migration commit and redeployment of
a pinned historical image.
