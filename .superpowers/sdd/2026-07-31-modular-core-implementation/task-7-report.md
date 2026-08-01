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
