# Modular core migration verification

## Decision

**AUTHORIZED WITH AN EXPLICIT EXCEPTION — remove the rollback implementation and retain one
modular production execution path.**

On 2026-08-02, the user explicitly authorized deletion of the rollback tree and its Bats coverage
even though the private-repository clear-S and ambiguous-S smoke runs were not performed. This
decision supersedes the original Task 8 ordering requirement that made those external smoke runs
a prerequisite for deletion.

The authorization covers the irreversible source-tree deletion. It does not convert skipped
checks into passing evidence and does not claim production readiness for an untested private
repository.

## Skipped private smoke

The following two checks are recorded as **SKIPPED BY EXPLICIT USER DECISION**:

- a real clear-S Issue ending in `aidd:done` with an unmerged pull request;
- a real ambiguous-S Issue ending in `aidd:needs-info` with a question comment.

No private fixture repository, production-scoped credentials, branch-rule administration,
authorized GitHub mutations, or model-spend authorization were supplied. Therefore there are no
real Issue URLs, run IDs, PR/comment URLs, production audit records, or production manifest
checksums to record.

## Retained evidence

The migration decision retains two independent evidence classes:

1. A real Docker four-fixture comparison executed through both image entrypoints.
2. Automated TypeScript unit/integration/e2e suites, typechecking, build behavior checks, and diff
   validation.

The Docker evidence remains untracked under `.cutover-data/` and is intentionally neither
deleted nor committed. Its approval record states:

| Field | Recorded value |
|---|---|
| Verified at | `2026-08-02T05:18:29.713Z` |
| Runner image | `sha256:a1ecd3892c6968f67436e6b3538ccc152c9c5f9224b348bbed706522670fb02f` |
| Comparison image | `sha256:8091d2af2a7c7ca2baec579bd5c6693acaf212456676d4fbb7882dc95f4640d5` |
| Fixture suite | `sha256:b93b7a8c26888905a9bf2e687dd795f6258551f08975fd7551fb879e71e144b4` |
| Contract version | `1` |

All four recorded fixtures were equal:

| Fixture | Modular exit | Comparison exit | Equal |
|---|---:|---:|---|
| `clear-s` | 0 | 0 | yes |
| `ambiguous-s` | 0 | 0 | yes |
| `design-blocked-m` | 0 | 1 | yes |
| `runner-crash` | 0 | 70 | yes |

The retained directory contains the approval plus controller artifacts, content-addressed
manifests, expected projections, comparison artifacts, and isolated workspaces. This is local
migration evidence only; it is not evidence of GitHub permissions, active branch protection,
live label transitions, real PR creation, or real question comments.

## Residual risks accepted

- GitHub adapter behavior has not been exercised end to end against the intended private
  repository with its actual fine-grained tokens and active branch rules.
- The real runner/model credential combination, allowlisted network path, rate limits, and model
  cost behavior have not been canary-tested in that repository.
- A clear task may fail to create its branch or PR, and an ambiguous task may fail to publish or
  retain its question state despite deterministic and adapter-level tests passing.
- Source-level rollback now requires reverting the migration commit and rebuilding/redeploying a
  pinned historical image instead of invoking an in-tree alternate launcher.
- The untracked `.cutover-data/` evidence is local and can be lost unless the operator archives
  it outside Git without committing credentials or mutable workspaces.

## Final suite

Post-deletion verification on 2026-08-02:

| Command | Result |
|---|---|
| `npm test` | PASS — 15 files, 185 tests |
| `npm run typecheck` | PASS — all package and controller projects |
| `npm run test:e2e` | PASS — 1 file, 4 tests |
| `npm --prefix apps/controller run build` | PASS — 364.4 kB bundle |
| `bash -n bin/aidd-autopilot scripts/build-image.sh scripts/install-launchd.sh` | PASS |
| `plutil -lint launchd/com.aidd-autopilot.watcher.plist.template` | PASS |
| `git diff --check` | PASS |

The installed npm executable warns that it does not officially support Node.js 22.22.2. The
commands above nevertheless exited 0. The workspace form of the controller build command was not
used because this npm executable resolves it to the root package; the package-local `--prefix`
form is the documented and verified command.

The migration-completion regression additionally proves that the removed source/image paths are
absent, the removed launcher command is rejected, current operator docs do not route to removed
commands, and the image builder emits only the modular runner image.

## Operational recommendation

Before enabling unattended production polling, run a supervised canary in the intended private
repository:

1. verify that `main` actively requires pull requests and that controller/runner tokens are
   distinct and least privilege;
2. run one deterministic clear-S Issue and one intentionally ambiguous-S Issue;
3. verify the resulting label, PR or question-comment URL, durable run record, manifest filename,
   and recomputed SHA-256 in the configured audit directory;
4. archive the redacted canary record and the retained `.cutover-data/` approval outside the
   worktree;
5. keep the migration commit ID and pinned historical image digest in the deployment runbook so
   rollback is a reviewed revert/redeploy operation.

Until that canary succeeds, operate with direct supervision and treat private-repository
production readiness as unproven.
