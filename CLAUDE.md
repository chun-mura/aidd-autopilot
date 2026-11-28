# CLAUDE.md

This repository is an operational tool, not a Claude Code plugin. A TypeScript controller owns
task state, GitHub labels/comments, and pull-request creation. An isolated Docker runner executes
the versioned aidd workflow and returns schema-validated artifacts. Humans write Issues, answer
questions, and review and merge pull requests.

## Architecture

- **Controller** (`apps/controller`, `packages/core`, `packages/adapter-github`): durable
  state, scheduling, restart reconciliation, GitHub mutation, configuration, and status.
- **Runner** (`packages/runner`, `packages/platform-docker`, `image`): isolated workflow
  execution and artifact finalization.
- **Workflow** (`packages/workflow-aidd`): triage, design, implementation, verification, and
  review without direct GitHub state mutation.
- **Operations** (`bin/aidd-autopilot`, `scripts`, `launchd`): one production route through
  the modular controller.

Design rationale lives in
`docs/superpowers/specs/2026-07-31-modular-core-design.md`. The completed migration decision,
retained evidence, and remaining operational risk are recorded in
`docs/verification/2026-07-31-modular-core-cutover.md`.

## Common commands

```bash
npm test
npm run typecheck
npm run test:e2e
scripts/build-image.sh
npm --prefix apps/controller run build
bin/aidd-autopilot controller tick
bin/aidd-autopilot controller status
bin/aidd-autopilot controller dry-run
scripts/install-launchd.sh
```

## Production release gates

Production `tick` reconciles existing runs before checking the dispatch gates. New dispatch
requires a digest-pinned runner image, `egress: "allowlist"`, a non-empty absolute
`data_directory`, valid repository workspace mappings, and separate controller, runner, and
model credentials. GitHub branch protection is external state: every target `main` branch must
require a pull request. No configuration flag substitutes for checking the active GitHub rule.

The migration-only dual-pipeline commands and rollback implementation have been removed. Do not
reintroduce another production launcher. If an operational rollback is needed, revert the
migration commit and restore its pinned image/configuration as a reviewed deployment change.

## Runtime invariants

- Controller is the only component allowed to mutate Issue state or create a pull request.
- Runner receives only a validated `RunRequest`; its stdout is validated JSON Lines containing
  versioned events and exactly one result.
- The runner parent owns event, manifest, and result finalization. `result.json` is the commit
  marker and refers to an immutable `manifest.<sha256>.json`.
- Every `RunRecord` pins workflow version, runner image digest, and adapter versions.
- Restart reconciliation and terminal cleanup must remain available even when a release gate
  blocks new dispatch.
- Workspaces are isolated per run and their origin is verified before execution.

## Egress and credentials

Allowlist mode puts the runner on an internal Docker network and routes permitted traffic through
the squid proxy in `image/proxy`. Add only the domains required by the workload. Although config
parsing accepts explicitly acknowledged open egress for status and recovery compatibility, the
production dispatch gate rejects it.

Credentials are injected at container start and must never be placed in command arguments, image
layers, artifacts, or logs. Use distinct least-privilege credentials:

- controller token: a dedicated fine-grained PAT with Issue and pull-request read/write, Contents
  read, and Administration read/write. For repository-level rulesets, the issuing user also needs
  repository admin access or a custom role that can edit repository rules. For rulesets inherited
  from an organization or enterprise, the issuing user also needs write access to that parent
  ruleset to read `bypass_actors`. Repository admin access and the edit-repository-rules role cover
  repository-level rulesets only. Metadata read alone cannot satisfy the production release gate;
- runner token: a separate PAT with working-branch Contents read/write only. Never use it as the
  controller token or expose the controller token to the runner;
- model token: runner-only OAuth token or API key.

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
suite above.
