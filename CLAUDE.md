# CLAUDE.md

This repository is an operational tool, not a Claude Code plugin. A TypeScript controller owns
task state, GitHub labels/comments, and pull-request creation. An isolated Docker runner executes
the versioned aidd workflow and returns schema-validated artifacts. Humans write Issues, answer
questions, and review and merge pull requests.

## Architecture

- **Controller** (`apps/controller`, `packages/core`, `packages/adapter-github`): durable
  state, scheduling, restart reconciliation, GitHub mutation, configuration, and status.
- **Runner** (`packages/runner`, `packages/platform-docker`, `image`): one run is a sequence of
  separate stage containers (seed, deps, agent, ingest, publish) on per-run network, proxy, and
  tmpfs volumes. Each stage gets only what it needs and is removed at the end of the run. The
  design is in `docs/superpowers/specs/2026-11-28-assurance-isolated-runtime-design.md`.
- **Workflow** (`packages/workflow-aidd`): triage, design, implementation, verification, and
  review without direct GitHub state mutation. It runs in the agent stage as uid 10001.
- **Operations** (`bin/aidd-autopilot`, `scripts`, `launchd`, `systemd`): one production route through
  the modular controller.

Design rationale lives in
`docs/superpowers/specs/2026-07-31-modular-core-design.md`. The completed migration decision,
retained evidence, and remaining operational risk are recorded in
`docs/verification/2026-07-31-modular-core-cutover.md`. The real-Docker boundary tests and their
run record are in `docs/verification/2026-11-28-assurance-boundary-docker.md`.

## Common commands

```bash
bin/aidd-autopilot init [flags]          # owner-only config skeleton; the model token is read from stdin, never an argument
bin/aidd-autopilot doctor [--offline]    # every prerequisite and dispatch gate as OK / NG / SKIP / WARN with a fix; exit 1 on any NG
npm test
npm run typecheck
npm run test:e2e
npm run test:docker          # real Docker; sets AIDD_DOCKER_TESTS=1; needs images built first; not run in CI
scripts/build-image.sh
scripts/check-vendor.sh      # vendor check against LOCK.json on the working tree; also run by build-image.sh and CI
scripts/check-home-paths.sh  # no /Users/<name>, /home/<name> or -Users-<name>- in tracked files (index); also run by CI
scripts/update-vendor.sh <name> <commit>   # raise a vendored plugin pin (aidd, superpowers); README "プラグインの pin を上げる"
npm --prefix apps/controller run build
bin/aidd-autopilot controller tick
bin/aidd-autopilot controller status
bin/aidd-autopilot controller dry-run
bin/aidd-autopilot controller stop --reason "<reason>"   # emergency stop: block dispatch, end in-flight runs as blocked
bin/aidd-autopilot controller resume                      # only after no unfinished run and no labeled resource remains
bin/aidd-autopilot controller verify-images               # runner/proxy digests exist locally and match; dispatch runs the same check
bin/aidd-autopilot controller report --since <date|7d> [--until <date>] [--format markdown|json]   # aggregate runs (numbers/codes only); run before prune
bin/aidd-autopilot controller prune --older-than <days> [--dry-run]   # delete terminal runs' records, artifacts, and workspaces
bin/aidd-autopilot controller cost [--since <date|Nd|Nh>] [--until <date>] [--by repository|day|month] [--json]   # spending as the period caps count it
scripts/install-launchd.sh     # macOS; scripts/install-systemd.sh on Linux
```

`npm test` excludes `tests/docker/**`. The docker project skips every test unless
`AIDD_DOCKER_TESTS=1` is set, so a plain `vitest` run does not touch Docker.

`.github/workflows/ci.yml` runs typecheck and `npm test` (which includes e2e) on macOS and on Ubuntu, and shellcheck,
`scripts/check-vendor.sh` and `scripts/check-home-paths.sh` on macOS, on pull requests and main. It does not run `npm run test:docker` or any real
model call, so the Docker-boundary run recorded in the verification document stays a required local
step (see the last paragraph below). README "CI" lists the same split.

## Production release gates

Production `tick` recovers existing runs (starts a worker for every started run with work left whose run lock
is free) before checking the dispatch gates. A lock-free `queued` run has started nothing; launching it counts as
dispatch, so it gets its worker only after every gate passed. New dispatch requires, when `max_concurrent_runs` is
above 1, that it times the per-run container limits (stage + proxy + two holders) fit in `docker info`'s CPUs and
memory (a single run is never refused for capacity), a digest-pinned runner image, a digest-pinned proxy image, `egress: "allowlist"`, a
non-empty absolute `data_directory`, valid repository workspace mappings, a model data policy
(classification, approver, and approval date) for every repository, and a GitHub App
configuration (`github_app`: App id, an owner-only private key file, and one installation id per repository
owner). Controller, runner, and model credentials must be separate. GitHub branch protection is external state: each repository's
resolved base branch (from `.aidd/autopilot.json`, the default branch when the file is absent) and the
pinned base branch of every `retry_wait` run (`main` for runs recorded before `base_branch` existed) must
require a pull request. No configuration flag substitutes for checking the active GitHub rule.

Every gate lives in `apps/controller/src/dispatch-gates.ts`. `tick` and `dry-run` call
`assertDispatchGates` (stops at the first refusal); `doctor` calls `evaluateDispatchGates`, which walks the
same list without stopping, and `status` runs the local part (`localDispatchGates`). Add or change a gate
there, never in one caller, and keep `apps/controller/test/doctor.test.ts` (doctor OK if and only if tick
dispatches, for the same inputs) passing.

The migration-only dual-pipeline commands and rollback implementation have been removed. Do not
reintroduce another production launcher. If an operational rollback is needed, revert the
migration commit and restore its pinned image/configuration as a reviewed deployment change.

## Runtime invariants

- Controller is the only component allowed to mutate Issue state or create a pull request. Its run workers
  (`controller run-worker <run_id>`, detached host processes the tick spawns) are part of the controller.
- Review risk (`review_risk`) only routes human review. The path match comes from the ingest stage (every commit) via
  the runner parent's `risk_path_matches` in `result.json`, never from the agent stage. The controller re-validates the
  untrusted model assessment in the `review_risk` artifact, treats anything missing or invalid as high, and in `label`
  mode applies only `aidd:risk-low` / `aidd:risk-high`. It never approves, merges, or assigns reviewers. A risk-phase
  failure never blocks a run, with one exception: the risk phase is read-only, and a commit or tree change there
  blocks the run as `risk_phase_modified_workspace`. A label failure is retried by reconcile like any GitHub step.
- The tick lock is held only for the tick's short section: scan, adoption, gates, the dispatch decision, writing
  `queued` RunRecords, and starting workers. It never waits for a run. Each run is advanced by exactly one worker,
  which holds the run lock (a flock on `<mode>/locks/<run_id>.lock`) for its whole life; the kernel drops it when
  the worker dies, so a free run lock on a run with work left means the next tick adopts it. A `starting`, `running`,
  or `collecting` run without a worker is adopted before the gates and blocked and cleaned up. A `queued` run
  without a worker is handed to one only after the gates pass, and that worker launches it. A worker that finds
  its run already finished exits without touching it.
- Dispatch fills at most `max_concurrent_runs` slots (a repository's `limits.max_concurrent_runs` may only narrow
  it): due `retry_wait` runs first, then answered needs-info Issues, then queued Issues oldest first. An Issue that
  has a non-terminal RunRecord is never dispatched again, whatever its labels say.
- Each stage container receives only its own inputs: the seed stage gets the bundle, the deps
  stage gets no secret, the agent stage gets the model token on stdin, the ingest stage has no
  network, and the publish stage gets the runner token on stdin. The controller token and the App
  private key are never passed to any container.
- Stage containers run with a read-only root, dropped capabilities, `no-new-privileges`, and the
  CPU, memory, pids, and nofile limits in HostConfig. Writable paths are size-limited tmpfs
  volumes only. The effective HostConfig is recorded per stage in `limits.json`; `Config.Env` is
  never recorded.
- The runner parent owns event, manifest, and result finalization. `result.json` is the commit
  marker and refers to an immutable `manifest.<sha256>.json`.
- Right before it starts each stage container, the runner parent atomically replaces `progress.json`
  (stage from the fixed stage list, start time; owner-only) in the run's workspace root, which no
  container mounts. `controller status` reads only that file for a live run's stage and treats
  anything absent or malformed as unknown. It never reads container output before ingest, so the
  workflow phase is not shown.
- Ingest validates the agent output in its own container and the host reads only verified,
  size-bounded regular files. A zero-commit success or split proposal and any change to an automatically executed
  path (`DEFAULT_AUTO_EXEC_PATHS` in `packages/runner/src/ingest.ts`, including `.claude/` directories and `.mcp.json`
  files at any depth) are rejected, so an Issue that needs such a change is not processable by autopilot and a human makes it. Plain
  instruction documents such as `CLAUDE.md` are only read and stay allowed.
- Every `RunRecord` pins workflow version, runner image digest, and adapter versions.
- An emergency stop (`controller stop`) writes `emergency-stop.json` (with a unique `id`) before it touches any run,
  and it waits for neither the tick lock nor any run lock to cut off in-flight work. While the marker exists, tick and dry-run refuse
  dispatch, and the controller re-checks it right before each runner launch, before each publication, and before
  each done mark. The staged runner re-checks it before every stage container starts, so the publish stage never
  starts under a stop. A run that stop reaches is cleaned up first and then blocked with the reason; it is never
  published. Stop visits every unfinished run: one whose run lock it can take, it finalizes itself; one a live worker
  owns, it removes that run's labeled containers (no lock), and the owning worker finalizes it. Stop repeats this only
  while a worker still owns a run, up to the wait, and reports `pending_runs` if any remain. A branch published before the stop may exist
  on the remote; the stop output names it (`runs[].branch`). Resume is refused while any run is unfinished or any
  labeled Docker resource remains, and it removes only the marker it validated. Launchd is not unloaded.
- Dispatch verifies that the local runner and proxy images exist and match their pinned digests before any
  container starts. `RunRecord` pins `runner_image_digest` and `proxy_image_digest`. Rollback is a config change
  to an earlier digest that passes `verify-images`; the code is not reverted for it. A runner image built
  before `workspace.base_branch` existed rejects new requests, so rolling the runner digest back past that
  change requires rolling the controller back too.
- `prune` removes only terminal runs older than the cutoff, and never one dispatched in the current UTC month
  (`kept_budget_period`): the period caps count spend from the RunRecords on disk. It deletes the artifact and workspace directories of
  every execution of a run, its run lock file and worker log, then the RunRecord last, so an interrupted prune is finished by the next one. It never
  touches unfinished runs, the stop marker, or unreadable records, and it refuses recorded paths outside its own
  mode directories.
- Restart reconciliation (adoption) and terminal cleanup must remain available even when a release gate
  blocks new dispatch. The launchd plist (`AbandonProcessGroup`) and systemd service (`KillMode=process`) keep the
  workers alive when the tick exits. Cleanup removes every container, volume, and network that carries the run
  label, and counts the leftovers afterwards.
- Workspaces are isolated per run. The workspace is a fixed copy of the base commit, transferred as
  a git bundle, and the host never runs git inside the source workspace.
- A knowledge proposal (Issue #30) is a separate branch, `<work branch>-knowledge`, made from the base commit by the
  workflow code (the knowledge phase has read-only tools). Ingest verifies its thin bundle on its own: every commit of
  `base..tip` may only append to regular `.md` files within the pinned `knowledge.paths` (no line removed, even one a
  later commit restores), within the line and byte limits. The knowledge push only uses what is left of the publish
  stage's time. A rejected proposal or a failed knowledge push drops only the proposal; the work branch's outcome never
  changes. The controller opens the `aidd:knowledge` pull request after the work pull request and before the done mark,
  under the same emergency-stop checks, and never approves or merges it.
- A repository's `.aidd/autopilot.json` is read only from its default branch, once per tick, and its resolved base
  branch and limits are pinned into the request and RunRecord. A repository may narrow the host limits, never widen them.
- Automations (`automations` in that file) only make the controller open an Issue; the Issue then takes the normal
  route. Nothing fires unless the host sets `budgets.automation`, and automation runs pass the same dispatch gates and
  BudgetLedger (plus the automation cap). The tick only writes a `queued` fire record and the automation state under
  `<data_directory>/production/`; the fire's worker runs the preflight and opens the Issue under its run lock. Under an
  emergency stop the tick decides nothing and moves no state, the worker re-checks the stop before the preflight
  container starts and before the Issue is opened, stop finalizes unfinished fires, and resume is refused while one remains.
  A fire held by a dead worker during the preflight fails closed.
- The preflight container has `--network none`, no secret (stdin, environment, or mount), uid 10001, a read-only root,
  dropped capabilities, `no-new-privileges`, the stage limits, and the fire's run label. Its output never reaches GitHub
  or a notification; only the exit code and a sanitized 1 KiB stderr tail stay in the controller's own state.
- An automation Issue's text is the repository owner's template plus escaped structured values the controller read
  from GitHub (never CI logs). An Issue counts as an automation Issue only when it carries the marker and this App's bot
  authored it.
- A follow-up run (`kind: "follow_up"`) adds commits to an existing autopilot pull request. Only a pull request with a
  ledger under `<data>/<mode>/pull-requests/` is one; the controller creates it before `markDone`. The trigger is a
  "changes requested" review from `OWNER|MEMBER|COLLABORATOR` only, or a settled GitHub Actions failure on the PR head
  (each workflow's latest run, all completed, one failed or timed out; at most once per head sha). Review text and the
  failed jobs' names and redacted, bounded log tails enter the prompt as delimited untrusted data (`UNTRUSTED_REVIEW`,
  `UNTRUSTED_CI_LOG`) and never reach labels or titles. The same CI failure coming back after a CI follow-up is counted
  and halts the PR at `max_consecutive_failures`. Event ids are saved in the RunRecord before the ledger, so a crash between the two never starts the
  same event twice. The run starts from the PR head pinned at dispatch; publish pushes fast-forward only, after checking
  that the remote tip still equals that head (`branch-moved` otherwise), and never forces. Only a `succeeded` follow-up
  is published; `blocked` and `no_changes` push nothing. Caps (runs, total budget, consecutive failures) and a merge
  conflict comment once and start nothing. Follow-ups use the same stop, cleanup, reconcile, concurrency, and prune
  paths as Issue runs; a ledger is pruned only after its pull request closed.
- Period caps (`budgets`, UTC day and month, overall and per repository) are checked in dispatch under the tick lock.
  A run is charged to the period of its `started_at` for its whole life, retries included; an unfinished run reserves
  its task budget less `consumed_usd`. A new Issue run or follow-up run is dispatched only if every applicable cap keeps
  spent + reserved + its budget within the cap, its `max_usd` is lowered to the period's remainder, and less than
  `MIN_RUN_BUDGET_USD` left holds it (no label change, no comment; status shows it and the notifier gets `budget_cap_reached`, once per cap and period by its id). Due retries are
  never held: they spend from the budget their run reserved. A repository's declared caps may only narrow the host's.
  `controller cost` sums with the same attribution (`summarizeSpending`); `report` windows by `state_changed_at`.
- Declared `verify.commands` are run by the workflow itself in the agent stage, never by the model. The model token is
  not in a command's environment, but the commands run as the workflow's uid, so they can still read it from
  `/proc/<workflow pid>/environ` (the exec-time copy), as the model's own Bash already can. No pull request is opened unless the last run passed every declared command in order;
  the controller re-checks this against the structured `harness_verification` artifact and composes the PR body's
  "## 検証" section from it. Command output goes only to the fix-phase prompt as untrusted data, never into artifacts
  or the PR body.

## Egress and credentials

Each stage runs on a per-run `--internal` Docker network and reaches the outside only through a
squid proxy (`image/proxy`) that is created for that stage and removed at the end of it. Its
allowlist is fixed at start: the defaults in `config/egress/` plus the stage's `egress_allowlist`
entries. Only the domains a stage needs are allowed. Although config parsing accepts explicitly
acknowledged open egress for status and recovery compatibility, the runtime always enforces the
stage allowlists, and the production dispatch gate rejects open egress.

Credentials are never placed in command arguments, container environment, labels, images,
artifacts, or logs. They are sent on stdin as a single JSON line to the one stage that needs them.
Use distinct least-privilege credentials (the controller's App token also carries Actions read, for the base-branch CI
failure trigger of automations and the PR CI failure trigger of follow-up runs):

- GitHub App: one App, whose private key file is owner-only (mode 0600 or 0400, owned by the
  controller user, not a symbolic link). Config load checks only the path; the key is read and
  validated into a `KeyObject` by the `github_app_key` dispatch gate and on the first token mint, so a
  bad key blocks dispatch while stop, status, resume, prune, reconciliation, and container cleanup keep
  working (cleanup that writes to GitHub fails until the key is fixed). The controller signs an RS256 JWT with it and mints installation access tokens itself
  (`packages/adapter-github/src/github-app.ts`). No PAT path exists;
- controller token: an installation token scoped to the configured repositories of that owner with
  `CONTROLLER_PERMISSIONS` (Issues and pull requests write, Contents read, Administration write).
  Administration write is there because GitHub returns ruleset `bypass_actors` only to
  a caller with write access to the ruleset; Metadata read alone cannot satisfy the production release
  gate. Rulesets inherited from an organization may also need the App's organization Administration
  permission, which is not requested (unverified on real GitHub); either way the gate fails closed. The
  token is cached in memory per owner and refreshed 10 minutes before expiry; it is never written to
  disk, logged, or passed to a container;
- runner token: minted per run right before the publish stage (after the emergency-stop check), scoped
  with `repositories: [<repo>]` and `permissions: { contents: "write" }` only, and never cached. A
  response whose permissions or repositories differ from the request is refused (metadata read may be
  listed or omitted). After the publish stage ends, or when it is refused before starting, the token is
  revoked with `DELETE /installation/token`; a failed revocation is warned without the token and does
  not change the run outcome. If the token's
  `expires_at` does not cover the publish stage timeout plus a 60-second margin, or minting fails, the
  publish stage does not start; no other credential is tried. Never add the App to a ruleset bypass list;
- model token: runner-only OAuth token or API key. The claude child process can read it, so use a
  least-privilege key and set the spend limit.

Model traffic carries workspace contents and the Issue body to the model API. Treat that as an
external transfer and record its approval in `repository_model_data_policies`.

Notifications (`notifications` in config.json) are sent by the controller on the host, not by a container, so
no stage allowlist applies. The webhook host receives metadata only: repository, Issue and pull-request numbers
and URLs, state, a reason code, and the controller's fixed text for that code. Never add the Issue body,
comments, code, the pull-request body, model output, the Issue block message, or the operator's stop reason to a
`NotificationEvent`. The webhook URL is a secret: it lives in an owner-only file (`webhook_url_file`, same checks
as the App key), is read when an event is sent, and never appears in config JSON, logs, RunRecords, artifacts,
or errors (failures are recorded by code in `data_directory/notifications/failures.jsonl`). Delivery is best
effort (5 s timeout, one retry) and never stops or changes a transition; sent ids are recorded so a repeated
transition does not notify twice. Dry-run never notifies. `controller stop` holds notifications for its whole
run and releases them (with `emergency_stop`, also sent when the marker write failed) in parallel after every
pass, bounded in total, so a slow webhook never delays cutting off in-flight work. `prune` removes notification
records older than its cutoff.

Configuration and controller data directories are owner-only because they contain secrets or
repository/run metadata.

## Security assumptions

This tool is suitable only for private repositories or repositories where every Issue/comment
author is trusted. Issue and comment bodies enter an auto-approved agent session, so author trust,
least-privilege credentials, egress restriction, and human pull-request review are all required
parts of the boundary. Never add auto-merge or direct pushes to `main`.

`aidd:needs-info` resumes only from trusted repository associations
(`OWNER|MEMBER|COLLABORATOR`). Do not loosen this check without introducing a stronger
authorization mechanism.

When changing controller state transitions, Docker launch arguments, artifact finalization, or
GitHub adapter behavior, run the focused regression first and then the complete verification
suite above. Changes to the stage containers, egress, or credential handling also need
`npm run test:docker` on a machine with Docker, and the run recorded in the verification document.
