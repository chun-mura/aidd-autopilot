# Task 6 Report: Add GitHub and Docker production adapters

## Status

DONE

Base HEAD: `a3c1ca64aa7de771d1b023d66aec6d5056d72ecd` (`feat/modular-autopilot-core`).

Implementation commit: `759b1b3701fffb35ca071535318a2c95eeb81ea0` (`feat: add GitHub and Docker adapters`).

## Changes

- Added `@aidd-autopilot/adapter-github`, with an Octokit-backed production transport and an injected transport boundary for tests. `GitHubIssueSource` lists/fetches Issues, atomically replaces state labels while preserving non-state labels, posts marker-tagged comments, and creates/reuses PRs using a durable run marker.
- Added `@aidd-autopilot/platform-docker`, with an injected command runner, internal-network-only runner launch, allowlisted squid proxy lifecycle, value-less secret environment names, two bind mounts only, result collection, and label-based recovery after controller restart.
- Replaced build-time marketplace HEAD fetches with vendored aidd `629eac736a7b2deb051b7b85c3d5960cd7d4b716` and superpowers `d884ae04edebef577e82ff7c4e143debd0bbec99` snapshots recorded in `image/vendor/LOCK.json`.
- Updated the runner image to contain the TypeScript runner/workflow bundles and no legacy GitHub Issue/PR implementation. `scripts/build-image.sh` validates vendor trees, creates lock/digest tags, checks both plugins load at runtime, and can atomically record the final image digest/tag in controller configuration.
- Added both adapter packages to the root strict typecheck command.

The existing core controller already persists `RunRecord.pull_request_url` before `markDone`; its crash-recovery regression remained green. Core and workflow import no concrete GitHub or Docker adapter.

## TDD RED evidence

1. `npm test -- --run packages/adapter-github/test/github-issue-source.test.ts` failed before implementation with `Failed to load url ../src/github-issue-source.js`; the package had no adapter source.
2. `npm test -- --run packages/platform-docker/test/docker-launcher.test.ts` failed before implementation with `Failed to load url ../src/docker-launcher.js`; the platform package had no launcher source.
3. The Docker focused test failed the new reproducible-build behavior because `runner_image_digest` remained `undefined`; the old build script neither tagged the image digest nor updated controller configuration.
4. Runtime inspection of the first built image showed both vendored plugins as `failed to load` with `cache-miss`. A build-script regression then failed because no `docker run --rm --entrypoint claude ... plugin list` check existed. Keeping the local marketplace overlay at a permanent image path and making that runtime check mandatory produced GREEN.
5. The controller-restart regression failed with `Runner is not active: run-42` because launcher recovery existed only in memory. Deterministic container names plus immutable run/result Docker labels made collection through a fresh launcher instance GREEN.

Every production behavior above was implemented only after its corresponding failure was observed.

## Verification

- `npm test -- --run packages/adapter-github/test packages/platform-docker/test` — passed during focused development.
- `npm test -- --run` — passed fresh after final changes: 11 files, 105 tests.
- `bats tests/*.bats` — passed fresh after final changes: 97 tests.
- `npm run typecheck` — passed fresh, including both new packages.
- `scripts/build-image.sh` — passed after final changes. It bundled runner/workflow, validated both vendor snapshots, built runner/proxy images, and passed the in-image plugin load check without fetching plugin marketplaces. Final runner image: `aidd-autopilot-runner:sha256-2651b42f2c6d90898f362de45fce0cd807a6dc50008b61d53b819f9ff3f37b93`.
- `git diff --cached --check -- . ':(exclude)image/vendor/**'` and the equivalent committed-range check — passed for owned source.

## Self-review

Review depth: deep (247 files and 40k+ added lines, overwhelmingly fixed vendor snapshots; new credential, subprocess, filesystem, network, and external API boundaries). Scope: on target.

- Confirmed only `packages/adapter-github` contains the new GitHub Issue/PR REST paths. `publishPullRequest` is the only new PR-creation call site.
- Confirmed the controller stores the returned PR URL before invoking `markDone`, and an existing core test proves retry reuses the stored URL.
- Confirmed runner secret values exist only in the Docker CLI child environment. Docker argv contains value-less `GH_TOKEN` / model credential names, errors are sanitized, and unrelated host variables are not forwarded.
- Confirmed runner launch always uses `aidd-autopilot-egress`, mounts only the artifact and configured target work directories, and fails closed if credentials, request validation, network creation, or proxy startup fail.
- Confirmed the runner image contains runner/workflow bundles but not `lib/github.sh` or the legacy pipeline.
- Confirmed vendored plugin source is committed as ordinary files rather than an embedded gitlink, fixed by upstream commit and tree checksum, and loaded from permanent local marketplace paths.
- Adversarial composition review found controller-restart recovery was initially volatile; this was fixed and regression-tested. Concurrent PR publication remains serialized by the current single-controller execution policy, while crash retries use the durable marker and recorded URL.

Check sign-off:

```text
files changed:    247 (+40323 -15)
scope:            on target
review depth:     deep
hard stops:       2 found, 2 fixed (plugin runtime cache-miss; embedded vendor gitlink)
specialists:      security (clean); architecture performed sequentially because the specialist thread was occupied
new tests:        14
verification:     105 TypeScript + 97 Bats + typecheck + image build -> pass
```

No unresolved high-confidence finding remains.

## Concerns

- The local executable is npm 6 running under Node.js 22, so every npm command prints an unsupported-version warning. Tests, typecheck, bundles, and image builds all completed successfully despite that environment warning.
- Immutable upstream vendor files contain pre-existing trailing whitespace, so an unscoped `git diff --check` reports those vendor lines. Owned source passes `diff --check`; the snapshots were intentionally not rewritten because doing so would falsify their locked upstream provenance.
