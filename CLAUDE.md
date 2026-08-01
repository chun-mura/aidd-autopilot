# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

This is **not** a Claude Code plugin. It is an operational tool with a TypeScript controller,
versioned request/result artifacts, a Docker runner, and an aidd workflow pack. The controller
is the only owner of task state, GitHub labels/comments, and PR creation. A human writes the
issue, answers questions, and reviews/merges the resulting PR. Design rationale lives in
`docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md` (Phase 1) and
`docs/superpowers/specs/2026-07-13-phase2-backlog-design.md` (future work).

The active modular implementation is split across these boundaries:

- **Controller** (`apps/controller`, `packages/core`, `packages/adapter-github`): host-side
  state, GitHub notification, configuration, status, and cutover commands.
- **Runner** (`packages/runner`, `packages/platform-docker`, `image`): isolated execution and
  artifact finalization.
- **Workflow** (`packages/workflow-aidd`): model phases without GitHub state mutation.
- **Rollback only** (`legacy/bin`, `legacy/lib`, `legacy/pipeline`, `legacy/tests`): retained
  Bash implementation. Do not delete it before cutover verification is recorded.

`lib/github.sh` is the only file shared by both sides (sourced directly by `bin/aidd-autopilot`
and copied into the image for `pipeline/common.sh`).

## Common commands

```bash
npm test                         # TypeScript unit/integration tests
npm run test:e2e                # controller-runner fixture migration tests
npm run typecheck               # all workspace typechecks
bats legacy/tests/*.bats        # rollback implementation tests
scripts/build-image.sh            # builds modular, legacy rollback, and proxy images
bin/aidd-autopilot controller tick
bin/aidd-autopilot controller status
bin/aidd-autopilot controller dry-run
bin/aidd-autopilot controller verify-cutover
bin/aidd-autopilot legacy poll    # rollback only
scripts/install-launchd.sh        # renders launchd/*.plist.template and (re)loads the watcher agent
```

Production tick is fail-closed until `verify-cutover` has run all four fixtures through the real
Docker entrypoints and written an approval bound to both immutable image IDs plus the fixture/expected-result
comparison contract. Approval expiry blocks only new dispatch; reconciliation and terminal cleanup continue. The legacy
pipeline is packaged in a separate `aidd-autopilot-legacy` image; its host launcher validates the
driver entrypoint before every start and never uses the modular `--request` entrypoint.

The remainder of this document describes rollback behavior under `legacy/`.
`legacy/tests/test_helper.bash`'s `setup_mock_bin` stubs `gh`,
`docker`, and `claude` as PATH-shadowing mock binaries logged to `MOCK_LOG`.

## Architecture

### Host side: watcher + label state machine

`bin/aidd-autopilot poll` (invoked every ~60s by launchd, see `launchd/*.template`) is the
watcher's whole loop, in this order:

1. **Supervise in-flight tasks** — for every file in `lib/state.sh`'s state dir
   (`~/.aidd-autopilot/state/*.json`, one per running container): if the container died without
   a terminal label transition, or exceeded `max_wall_clock_minutes`, reap it (`_reap_task` in
   `bin/aidd-autopilot`) — kill if still running, force the issue to `aidd:blocked` if it was
   still `aidd:running`, capture container logs, append a `history.jsonl` record, delete the
   state file.
2. **Resume `aidd:needs-info`** — for every such issue, if the *last* comment passes
   `gh_last_comment_is_human` (see Security below), flip the label back to `aidd:run`.
3. **Dispatch one new task** — only if no state file exists at all (Phase 1 hard cap:
   concurrency = 1, across *all* configured repos, checked before iterating `AP_REPOS`).

Labels *are* the state machine (`aidd:run → aidd:running → {aidd:done | aidd:needs-info |
aidd:blocked}`); there is no separate host-side task DB. `lib/state.sh` files are only a
liveness/ownership record (container id, log dir, start time) used to detect crashes/timeouts —
GitHub is the source of truth for what state a task is logically in. `gh_transition`
(`lib/github.sh`) always removes every other `aidd:*` label before adding the new one, so a
label-query failure aborts the transition rather than risk two state labels coexisting.

`cmd_run` in `bin/aidd-autopilot` deliberately orders "start container → write state → flip
label" — if `state_write` fails, the just-started container is killed so it can't be dispatched
again next poll without a corresponding state record.

`history.jsonl` (`lib/state.sh: history_append`) gets one line per terminated task
(`repo, issue, outcome, total_usd, duration_sec, finished_at`), read from the container's
`$ART/FINALIZED` marker and `$ART/usage.json`; it's the only persistent record of cost/outcome
over time and drives `aidd-autopilot status`'s `history_summary`.

### Container side: driver.sh phase state machine

`legacy/pipeline/driver.sh` is the rollback image `ENTRYPOINT`. It clones the repo, checks out/creates branch
`aidd/issue-<N>`, then runs phases from `pipeline/phases.sh` sequentially:
`phase_triage → [phase_design if size != S] → phase_implement → phase_verify →
phase_review_and_pr`. Each phase is a **separate** headless `claude -p` invocation
(`ap_claude` in `pipeline/common.sh`) using a prompt file from `pipeline/prompts/`; state is
handed between phases only via JSON files under `$ART` (`/work/artifacts`, bind-mounted to the
host log dir) — never via a shared long-lived session. This bounds context growth and lets each
phase be independently retried/validated by schema (`jq -e` checks in `phases.sh`) rather than
trusting the model's stdout.

Key mechanics worth knowing before touching `driver.sh` or `phases.sh`:

- `ap_claude` accumulates `usage.json.total_usd` across phases and returns exit code `42` the
  moment cumulative cost exceeds `AP_MAX_USD` — `driver.sh`'s `ERR` trap
  (`finalize_blocked_on_error`) specifically checks for that code to produce a "budget exceeded"
  message instead of a generic crash message.
- `ap_claude` also classifies Claude failures from stdout JSON + stderr (`ap_classify_claude_failure`):
  **rate limit** → sleep `AP_RATE_LIMIT_SLEEP_SEC` (default 60) and retry once, then exit `43` if
  still limited; **auth** → exit `44` with no retry; anything else → original non-zero exit, no
  retry. Do not add a watcher-level task re-dispatch for generic `blocked` — that would re-run
  injection-suspect work. The trap maps 43/44 to distinct Issue comments.
- `phase_design` enforces its own retry cap (generate → review → fix, up to 3 reviews / 2 fixes)
  in shell, not in the prompt — the agent cannot loop indefinitely, and the driver (not the
  agent) is the one that writes the authoritative `design_result.json`.
- Every terminal outcome goes through `ap_finish` (`pipeline/common.sh`): it transitions the
  label, posts the comment, and writes `$ART/FINALIZED`. The watcher's crash-detection depends
  on `FINALIZED` existing — any new terminal path must call `ap_finish`, not just `gh_transition`
  directly, or the watcher will treat a clean finish as a crash and reap it.
- `finalize_blocked_on_error` is the `ERR` trap covering *any* unhandled failure: it pushes the
  WIP branch (if there are unpushed commits) and force-transitions to `aidd:blocked` so a
  container never just silently exits leaving the issue on `aidd:running`. `[ -f "$ART/FINALIZED" ]`
  guards it from double-firing after a clean `ap_finish`.
- `phase_triage`'s ambiguity path counts prior "question" comments
  (`gh_question_rounds`, keyed on the `aidd-autopilot:question` HTML marker) and gives up to
  `aidd:blocked` after 2 rounds rather than looping `needs-info` forever.

### Egress allowlist (config `egress: "allowlist"`, the default)

Implemented entirely in `lib/container.sh` + `image/proxy/*`, no in-container enforcement:
the runner container is attached *only* to an `--internal` Docker network
(`aidd-autopilot-egress`), which has no route to the outside world at all. A squid sidecar
(`aidd-autopilot-proxy`, built from `image/proxy/Dockerfile`) is the sole bridge — it's attached
to both the internal network and the default bridge, and `image/proxy/generate-squid-conf.sh`
renders a default-deny squid config allowing CONNECT/HTTP only to
`AP_EGRESS_DEFAULT_DOMAINS` (Anthropic API, GitHub, and the major package registries; see
`lib/container.sh`) plus per-config `egress_allowlist` additions. `container_ensure_egress`
recreates the proxy whenever the resolved domain list changed since it last started, so editing
`egress_allowlist` in `config.json` takes effect on the next task without a manual rebuild.
Setting `egress: "open"` skips all of this and uses the default Docker bridge — a real reduction
in the sandbox, not just a config toggle, so treat it as a deliberate trust decision, never a
default for a new repo.

### Legacy config surface (`~/.aidd-autopilot/legacy-config.json`, chmod 600 enforced by `legacy/lib/config.sh`)

`config_load` type-checks every field before use — a stringly-typed number (e.g.
`max_usd_per_task: "10"`) would otherwise silently compare `false` forever and disable the
budget guard. Required fields: `repos`, immutable `image` (raw Docker image ID or registry digest), `github_token`, `anthropic_auth_mode`
(`oauth`|`api_key`), `anthropic_token`. See `README.md`'s config table for the full field list
and defaults (`max_wall_clock_minutes`, `max_usd_per_task`, `container_memory`,
`container_pids_limit`, `egress`, `egress_allowlist`, `proxy_image`,
`container_runtime`).

## Security assumptions — read before changing anything here

This tool is explicitly documented (README.md, design spec) as **safe only for private
repositories, or repositories where every issue/comment author is fully trusted**. Any change
that weakens these assumptions is a security regression even if it "still passes tests":

1. **Issue and comment bodies flow directly into an auto-approved agent session.**
   `phase_triage` feeds the full issue title/body/comment thread
   (`gh_issue_context` in `lib/github.sh`) to a `claude -p --dangerously-skip-permissions`
   session with no human approval gate on tool use. Anyone who can comment on or file an issue
   on the target repo can attempt prompt injection against a session that has git push and
   (network-permitting) broader tool access. This is why egress allowlisting and PAT scope
   minimization matter — they are the containment, not the trust boundary itself (the trust
   boundary is "who can write to this repo").
2. **`aidd:needs-info` can be resumed by *any* comment that isn't clearly the agent's own and
   isn't a drive-by.** `gh_last_comment_is_human` (`lib/github.sh`) only checks two things: the
   comment doesn't contain the `AP_MARKER` HTML comment (so it's not the agent talking to
   itself), and `authorAssociation` is `OWNER|MEMBER|COLLABORATOR`. It does **not** verify the
   commenter is answering the specific questions the agent asked, or is the issue author. Any
   collaborator's comment on a `needs-info` issue — even unrelated to the pending questions —
   will flip the label back to `aidd:run` and re-trigger triage with the full (possibly
   adversarial) comment thread as context. Do not loosen the `authorAssociation` check without
   understanding this is the only gate preventing arbitrary re-triggering.
3. **Credentials are injected as env vars at container start, never baked into the image or
   written to disk in the container** (`_container_build_run_args` in `lib/container.sh` uses
   value-less `-e NAME` after `export`, specifically to keep tokens out of `docker inspect
   .Args`/`ps`). Preserve this pattern for any new secret — do not add secrets to `CMD`/`ARG`,
   image layers, or log output. `state.sh` and `history.jsonl` writes use `chmod 700`/`umask 077`
   because they store repo/issue names, not secrets, but the discipline of "assume local
   multi-user host" still applies.
4. **`main` branch push protection on the target repo is a documented external prerequisite**,
   not something this tool enforces — the fine-grained PAT is scoped to
   contents+PR+issues read/write, but nothing here stops a compromised session from opening a
   malicious PR; the human PR review is the last line of defense, by design (no auto-merge, ever).
5. **Container image supply chain**: `image/Dockerfile` installs the `aidd` and `superpowers`
   Claude Code plugins from their marketplaces at latest `HEAD` on every build — there is no
   version pinning today (noted as a tracked gap in the Dockerfile comment and the Phase 2
   backlog spec). Be aware a build today may not reproduce a build tomorrow, and a compromised
   upstream marketplace would land directly in the runner image.

When modifying `lib/github.sh`, `pipeline/driver.sh`, `pipeline/phases.sh`, or `lib/container.sh`,
re-read the relevant section above and check whether the change touches one of these five
invariants before shipping it.
