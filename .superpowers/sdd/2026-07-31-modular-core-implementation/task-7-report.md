# Task 7 Report: Controller composition, legacy shadow, and cutover

## Status

DONE — cutover-ready.

Base commit: `e21ce58b50e0299fcc6189f0a8071d6fdab57f9f`.

Implementation commit: `0ac2a310cb6b0a51a884ffdebec08d47162cba03` (`feat: compose modular autopilot controller`).

## Changes

- Added the production controller composition root and `controller tick`, `status`, `dry-run`, and `compare` commands. Configuration is opened without following symlinks, requires owner-only `0600` permissions, separates controller, runner, and model credentials, validates image digests, repository mappings, resource limits, and open-egress acknowledgement.
- Added an owner-only controller data directory, atomic state files, and a race-safe tick lock with stale-lock quarantine and ownership checks. Restart reconciliation handles every nonterminal run before dispatching new work.
- Added standalone per-execution Git clones under separate production and shadow roots. Retries receive fresh execution IDs, artifacts, workspaces, and containers while retaining one durable logical run and cumulative cost/time budgets.
- Split local workspace validation from production remote validation. Shadow mode performs real Docker/workflow execution without GitHub credentials or remote mutation. Production push uses a canonical authenticated HTTPS remote, an explicit refspec, and remote-HEAD verification; transient push/remote failures remain retryable.
- Added canonical migration artifacts and comparison across controller shadow, native runner output, and legacy dry-run, including terminal status, PR body, total cost, validation summary, runner crashes, and missing finalization.
- Added durable `needs_info` resumption from trusted human comments with a two-round cap. Missing/invalid model cost now fails closed, and retries receive only the remaining cost and wall-clock allowance.
- Added shared versioned egress defaults and wired Docker memory/PID limits. The root command and launchd now select the modular controller while the executable legacy pipeline remains available through `aidd-autopilot legacy poll` for rollback.

## TDD evidence

The implementation and each review fix were preceded by a focused failing regression. RED was observed for the missing controller/fixtures and CLI routing, credential separation, open-egress wiring, locking, repository mapping and reconciliation, canonical shadow/legacy projections, rollback configuration, real shadow execution, retry exhaustion and identity, legacy PR-body/full dry-run behavior, budget enforcement, resource limits, workspace isolation, needs-info resumption and cap, shared egress defaults, invalid/missing model cost, cumulative retry budgets, explicit authenticated push, retryable remote failures, and the local/remote verification split. Every regression passed after its corresponding implementation.

## Review

Deep architecture and security reviews covered configuration, filesystem ownership, locking, credentials, Docker isolation, egress, Git remotes, retry durability, migration projection, and legacy rollback. Findings were fixed through additional RED/GREEN cycles, including orphan reconciliation, real shadow execution, canonical artifact comparison, repository/canonical-origin enforcement, secure data/lock handling, budget and model-cost fail-closed behavior, standalone workspace lifecycle, fresh retry execution identity, full legacy terminal projection, needs-info trust/capping, resource limits, shared egress policy, authenticated explicit branch push, cumulative retry limits, retryable remote errors, and private-repository-safe local/remote inspection. Final security and architecture reviews reported no remaining findings.

## Verification

- `npm run test:e2e -- --run tests/e2e/controller-runner.test.ts` — 1 file, 4 tests passed.
- `npm test` — 15 files, 185 tests passed.
- `npm run typecheck` — passed.
- `npm run test:e2e` — 1 file, 4 tests passed.
- `bats legacy/tests/*.bats` — 98 tests passed.
- `npm --prefix apps/controller run build` — passed; generated ignored controller bundle (363.2 kB).
- `plutil -lint launchd/com.aidd-autopilot.watcher.plist.template` — passed.
- `git diff --check` and `git diff --cached --check` — passed.

## Concerns

- The local npm executable warns that it does not officially support Node.js 22.22.2. All tests, typechecking, and builds nevertheless completed successfully.

## Fix Round 1: independent cutover review

Implementation commit: `c177201` (`fix: harden modular controller cutover`).

### Changes

- Added a dedicated legacy rollback image whose entrypoint is the retained Bash driver. Both controller and legacy configuration now receive raw immutable Docker image IDs; legacy configuration rejects missing or mutable image references, and the launcher rejects the modular runner entrypoint.
- Added `controller verify-cutover`, which runs `clear-s`, `ambiguous-s`, `design-blocked-m`, and `runner-crash` through the actual modular Docker runner/workflow entrypoint and legacy dry-run entrypoint. It validates fixture-specific exit codes and canonical expected artifacts as well as legacy/modular equality.
- Bound owner-only cutover approval to both immutable images, executable fixture content, expected outcomes, and the comparison-contract version. Verification workspaces use per-run UUID directories and approval invalidation/publication is serialized.
- Split scheduler recovery from dispatch: in-flight collection and terminal cleanup continue without approval, while `retry_wait` and queued work remain gated until approval and workspace checks pass.
- Persisted canonical `predicted-result.json` for shadow-mode launch/collection failures and other resultless terminal paths.
- Replaced the tick lock with a shared process lock used by both scheduling and approval publication. It records PID/start/boot identity, fails closed for unverifiable live owners, retains a conservative fallback for persisted legacy owners, and serializes acquisition/reclamation with a parent-held BSD advisory lock established through `lockf`.

### TDD and review evidence

Focused RED regressions were observed before each implementation change, including mutable/missing legacy images, modular-entrypoint rollback, missing durable shadow predictions, terminal cleanup omission, PID reuse, approval bypass on retries, matching-but-wrong fixture output, missing modular result, concurrent verification workspace reuse, stale publication locks, and concurrent stale-lock reclamation. Each regression passed after its corresponding implementation.

Independent architecture and security reviews examined the complete staged change. Review rounds found and drove fixes for expected-outcome validation, complete approval binding, recovery/dispatch separation, immutable rollback configuration, PID identity handling, concurrent verifier isolation, and stale-lock acquisition races. Final architecture and security reviews reported no remaining HIGH or MEDIUM findings.

### Verification

- `npm test` — 15 files, 203 tests passed.
- `npm run typecheck` — passed.
- `npm run test:e2e` — 1 file, 11 tests passed.
- `bats legacy/tests/*.bats` — 101 tests passed.
- `npm --prefix apps/controller run build` — passed; generated ignored controller bundle (385.9 kB).
- `npm --prefix packages/runner run build` and `npm --prefix packages/workflow-aidd run build` — passed.
- `bash -n` for build, fixture, and changed legacy shell scripts — passed.
- `plutil -lint launchd/com.aidd-autopilot.watcher.plist.template` — passed.
- `git diff --check`, `git diff --cached --check`, and the `check` skill test script — passed.

### Environment constraint

The Docker 29.4.0 client is installed, but the local OrbStack daemon socket is absent. Therefore a real image build and daemon-backed `verify-cutover` execution could not be run in this environment. The verifier invokes the actual Docker CLI contract and image entrypoints in production; deterministic process-level Docker tests exercised all four fixtures, expected artifacts, exit contracts, concurrency, and hard-gate failure paths.

## Fix Round 2: daemon-backed cutover validation

The OrbStack daemon became available and exposed two portability defects that the process-level Docker double could not reproduce. Fixture repositories inherited the host's global Git template hooks, causing the legacy fixture commit to invoke an unavailable `git-secrets` command. The modular image also omitted the workflow prompt assets expected by the bundled workflow at `/opt/assets/prompts`, so triage failed before model execution.

The verifier now initializes both fixture repositories with an explicitly empty Git template directory. The modular image copies root-owned workflow assets to their runtime-relative path, and the image build proves the prompts are readable but not writable by the runner before producing the legacy image. Deterministic regressions cover both boundaries.

### Daemon-backed verification

- Runner image: `sha256:a1ecd3892c6968f67436e6b3538ccc152c9c5f9224b348bbed706522670fb02f`.
- Legacy image: `sha256:8091d2af2a7c7ca2baec579bd5c6693acaf212456676d4fbb7882dc95f4640d5`.
- `controller verify-cutover` — all four fixtures matched their expected canonical artifacts: `clear-s` (0/0), `ambiguous-s` (0/0), `design-blocked-m` (0/1), and `runner-crash` (0/70), where each pair is modular/legacy exit code.
- `npm test` — 15 files, 204 tests passed; `npm run test:e2e` — 12 tests passed; `bats legacy/tests/*.bats` — 101 tests passed.
- `npm run typecheck`, controller/runner/workflow builds, shell syntax checks, launchd plist validation, and `git diff --check` — passed.
