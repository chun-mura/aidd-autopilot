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

## Fix Round 1

Status: DONE

Base commit: `638e82ae4344db2d7b87bcfc1254b8d4666367f0` (`docs: record production adapters task report`).

Implementation commit: `6d283888f114ec688d328533076dcf43f089bf32` (`fix: harden production adapter recovery`).

### Changes

- Docker now inspects `{{.Internal}}` and fails closed if the configured egress network already exists but is external.
- Runner collection no longer removes the container. The controller durably records the validated result and a pending-cleanup marker before calling the new cleanup port, then durably records cleanup completion. Cleanup failures, controller crashes, invalid results, restarts, Docker wait failures, and already-removed containers are recoverable without recollecting or losing the result path.
- Regenerated `package-lock.json` as lockfile v3. A clean isolated install resolves `@octokit/core@7.0.6` for `@aidd-autopilot/adapter-github`.
- Vendor lock schema v2 now records the exact upstream Git commit and tree plus the raw commit object. The build verifier hashes the commit object, verifies its referenced tree, and reconstructs each vendored Git tree with byte-preserving attributes, so content, line endings, executable mode, entry type, and symlink target are all covered without a network marketplace fetch.
- GitHub state comments now carry a per-run/per-state marker and search all comment pages before posting. A retry after comment creation but before label replacement reuses the existing comment. Issue context also includes every comment page.

### TDD RED evidence

1. The external-network regression resolved successfully instead of rejecting because the old inspect only checked whether the name existed.
2. The durable-cleanup regression observed `resultWasDurableAtCleanup === false`; Docker collection also issued `rm` before controller persistence. The wait-failure regression reported a missing result instead of a wait failure. Additional crash-window and invalid-result cleanup tests proved the persisted result/cleanup marker was required for retry.
3. A clean offline `npm ci --ignore-scripts --dry-run` failed against the old v1 lock while trying to supplement missing workspace/dependency metadata.
4. Copied-vendor tampering of file mode, symlink target, and entry type all passed the old content-only verifier. A CRLF-only content change also passed the first Git-tree implementation until filters were disabled, proving byte preservation was necessary.
5. GitHub adapter focused tests posted two identical blocked comments after a simulated post-before-label failure; expected run/state markers were absent.
6. The pagination regression returned 100 comments instead of 101 and made only one comments request.

Every production fix above followed an observed failing regression.

### Verification

- `/Users/nakamurakohki/.volta/bin/npm test -- --run` — 11 files, 120 tests passed.
- `bats tests/*.bats` — 97 tests passed.
- `/Users/nakamurakohki/.volta/bin/npm run typecheck` — passed for all packages.
- Isolated `/Users/nakamurakohki/.volta/bin/npm ci --ignore-scripts --offline` — passed; `npm ls @octokit/core --workspace @aidd-autopilot/adapter-github` resolved `@octokit/core@7.0.6`.
- `./scripts/build-image.sh` — passed vendor provenance verification, runner/proxy builds, and in-image plugin load verification. Runner digest: `sha256:2e57bffbe5f16787b1e3e010d53caac60b6c748e3eeef52718c5269ac0e70425`.
- `git diff --check` — passed.

### Check sign-off

```text
files changed:    15 (+1505 -286)
scope:            on target
review depth:     deep
hard stops:       1 found, 1 fixed (invalid-result cleanup / credential-bearing stopped container retention)
specialists:      security, architecture
new tests:        15
verification:     120 TypeScript + 97 Bats + typecheck + clean install + image build -> pass
```

The additional architecture finding for cached-container cleanup was fixed. The architecture review also noted the cost of retrieving all comments; this is retained because full pagination is an explicit Fix Round 1 requirement, while a bounded-context or summary policy would require a separate product decision. No unresolved high-confidence finding remains.

## Fix Round 2

Status: DONE

Base commit: `70237580b279d5970c177ec91a6c4425ede716a8` (`docs: record adapter hardening fix round`).

Implementation commit: `cdc0eeae6f2a1dfee4bf49c55bcd15728be78ce9` (`fix: harden adapter recovery boundaries`).

### Changes

- `scripts/build-image.sh` now derives both vendor verification and Docker build context from one canonical `AP_BUILD_CONTEXT`; the former `AP_VENDOR_ROOT`/`AP_VENDOR_LOCK` override path is gone, eliminating verification of one vendor tree while copying another into the image.
- Starting records are cleanup-pending before launch. A post-launch persistence failure immediately attempts cleanup; a restart can recover the labeled container from a durable starting record, and the new explicit `launch_recovery_failed` state transition records the terminal outcome.
- Unreadable/missing completed results and invalid results persist a cleanup-pending terminal record before notification and run cleanup even when `markBlocked` fails. Transient collection failures remain `collecting` so Docker wait/daemon recovery is not converted into a destructive terminal cleanup.
- Existing egress proxies are reused only when running with the intended image, non-privileged mode, `cap_drop=ALL`, `no-new-privileges`, membership in the internal egress network, and the configured allowlist. Every Docker proxy maintenance subprocess receives the same minimal host environment used by runner operations.
- GitHub adapter pagination now covers queued Issues and PR marker lookup, so a page full of pull requests cannot starve queued work and an older PR marker prevents duplicate creation.

### TDD RED evidence

1. A custom verified build context still produced Docker commands against the repository root; the regression expected the custom context path and received the original path.
2. Before the cleanup changes, unreadable collection escaped without cleanup; `markBlocked` failure and running-state persistence failure left `cleanedRuns` empty; recovery left the record in `starting`. A transient collection regression also showed the old code terminally blocked instead of rethrowing and retaining `collecting`.
3. A running proxy with the correct allowlist but wrong image was reused (`network`, `inspect` only), and proxy command invocations inherited no explicit environment.
4. The proxy maintenance environment regression demonstrated that a host `SECRET` variable was not constrained by the previous invocation contract.
5. PR marker lookup returned a newly created pull request URL from page one instead of the existing marker on page two.
6. A first page containing 100 pull requests returned no queued work, instead of reaching the Issue on page two.

### Verification

- `/Users/nakamurakohki/.volta/bin/npm test -- --run` — 11 files, 131 tests passed.
- `bats tests/*.bats` — 97 tests passed.
- `/Users/nakamurakohki/.volta/bin/npm run typecheck` — passed for all packages.
- `./scripts/build-image.sh` — passed with the canonical default build context, vendor provenance verification, runner/proxy builds, and in-image plugin load check. Runner digest: `sha256:2e57bffbe5f16787b1e3e010d53caac60b6c748e3eeef52718c5269ac0e70425`.
- `git diff --check` — passed.

### Check sign-off

```text
files changed:    10 (+326 -46)
scope:            on target
review depth:     standard
hard stops:       2 found, 2 fixed (transient collection cleanup; unmodelled starting recovery transition)
specialists:      security (clean), architecture
new tests:        11
verification:     131 TypeScript + 97 Bats + typecheck + image build -> pass
```

No unresolved high-confidence finding remains.

## Fix Round 3

Status: DONE

Base commit: `5b82e52` (`docs: record adapter recovery fix round`).

### Changes

- Egress proxy reuse now compares the existing container's immutable `.Image` ID with the configured image reference's current `.Id`, instead of comparing the mutable `.Config.Image` string.
- Rebuilding `aidd-autopilot-proxy:latest` therefore causes the stale proxy container to be removed and recreated. The added image-inspection command uses the same minimal Docker host environment as all other proxy maintenance commands.

### TDD RED evidence

The new tagged-image rebuild regression failed against the old implementation after only the network and container inspections: the matching `aidd-autopilot-proxy:latest` configuration string caused the stale `sha256:old` container to be reused, so no image inspection or replacement commands were issued. Comparing the container and configured image IDs made the regression GREEN.

### Verification

- `/Users/nakamurakohki/.volta/bin/npm test -- --run packages/platform-docker/test/docker-launcher.test.ts` — 1 file, 21 tests passed.
- `/Users/nakamurakohki/.volta/bin/npm test -- --run` — 11 files, 132 tests passed.
- `/Users/nakamurakohki/.volta/bin/npm run typecheck` — passed for all packages.
