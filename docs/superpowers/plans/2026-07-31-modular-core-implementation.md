# Modular Autopilot Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** GitHub・Docker・Claude Code を初期 adapter として維持しつつ、controller が状態と外部通知を一元所有する TypeScript モジュラーコアへ aidd-autopilot を移行する。

**Architecture:** npm workspaces 内に contracts、core、runner、workflow-aidd、GitHub adapter、Docker platform、controller app を置く。controller と runner は versioned artifact JSON だけで接続し、GitHub のラベル・コメント・PR 作成は controller だけが実行する。旧 Bash pipeline は新系の dry-run 並走が成功するまで残す。

**Tech Stack:** Node.js 22、TypeScript、npm workspaces、Vitest、Ajv、json-schema-to-ts、Octokit、Docker CLI、Claude Code CLI、既存 Bats。

## Global Constraints

- Node.js は 22 以上を必須とし、npm workspaces を使用する。
- `RunRequest`、`RunResult`、`RunEvent` の JSON Schema を artifact 契約の唯一の正本にする。
- core と workflow は GitHub、Docker、Claude Code の具体実装を import しない。
- GitHub Issue のラベル・コメント・PR 作成は controller の GitHub adapter だけが実行する。
- runner が外部に書き込める対象は作業ブランチと artifact ディレクトリだけに限定する。
- workflow は runner の子プロセスとして実行し、artifact ディレクトリやfinalize capabilityを受け取らない。request は標準入力、event / result は versioned JSON の標準出力プロトコルで返す。
- runner image は aidd / superpowers を固定コミットの vendor source から導入し、marketplace の HEAD をビルド時に取得しない。
- egress allowlist、最小権限 token、main への直 push 禁止、人間によるマージ判断を維持する。
- controller には GitHub fine-grained token（Issues / Pull requests の Read+Write、Contents の Read）が必要である。
- runner には作業ブランチへの push 権限を持つ GitHub token と、Claude Code OAuth token または Anthropic API key が必要である。
- 初期 platform は Docker / OrbStack、初期 scheduler は macOS launchd とする。

---

## File structure

```text
package.json                              # workspace scripts and dev dependencies
tsconfig.base.json                        # strict TypeScript compiler policy
packages/contracts/                       # schema, generated types, validators
packages/core/                            # state machine, RunRecord store, ports, controller service
packages/runner/                          # RunRequest consumer and artifact result writer
packages/workflow-aidd/                   # aidd workflow definition and Claude executor port
packages/adapter-github/                  # Issue / PR adapter for controller only
packages/platform-docker/                 # Docker runner launcher and egress binding
apps/controller/                          # composition root and CLI
fixtures/workflows/                       # deterministic fake workflow for integration tests
tests/e2e/                                # contract-to-controller integration tests
legacy/                                   # relocated current Bash implementation during migration
```

`packages/contracts` has no runtime dependency other than Ajv. `packages/core` depends only on contracts. adapter and platform packages depend on core ports and contracts. `apps/controller` is the only production composition root. `packages/runner` consumes contracts plus a workflow package, but does not depend on controller or GitHub adapter.

## Task 1: Establish the TypeScript workspace and artifact contracts

**Files:**
- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `packages/contracts/package.json`
- Create: `packages/contracts/tsconfig.json`
- Create: `packages/contracts/src/schemas.ts`
- Create: `packages/contracts/src/validate.ts`
- Create: `packages/contracts/src/index.ts`
- Create: `packages/contracts/test/contracts.test.ts`
- Create: `vitest.workspace.ts`
- Modify: `.gitignore`

**Interfaces:**
- Produces `RunRequest`, `RunResult`, `RunEvent`, `validateRunRequest(value)`, `validateRunResult(value)`, and `validateRunEvent(value)` for every later package.
- `RunResult.status` is exactly `succeeded | needs_info | blocked | failed`.

- [ ] **Step 1: Write failing contract tests**

```ts
import { describe, expect, it } from "vitest";
import { validateRunRequest, validateRunResult } from "../src/index.js";

describe("artifact contracts", () => {
  it("accepts a version 1 request", () => {
    expect(validateRunRequest({
      schema_version: 1, run_id: "run-1", task: { provider: "github", repository: "o/r", issue_number: 7 },
      issue_context: { title: "x", body: "", comments: [] }, workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
      workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
    })).toMatchObject({ ok: true });
  });

  it("rejects an unknown result status", () => {
    expect(validateRunResult({ schema_version: 1, run_id: "run-1", status: "done" }).ok).toBe(false);
  });
});
```

- [ ] **Step 2: Run the contract test and verify it fails**

Run: `npm test -- --run packages/contracts/test/contracts.test.ts`

Expected: FAIL because the workspace and contract exports do not exist.

- [ ] **Step 3: Add workspace configuration and strict compiler settings**

Create root `package.json` with npm workspaces for `packages/*` and `apps/*`; add `typecheck`, `test`, and `test:e2e` scripts. Add `typescript`, `vitest`, `ajv`, and `json-schema-to-ts` as root development dependencies. Configure `tsconfig.base.json` with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `moduleResolution: "NodeNext"`, and `target: "ES2022"`.

- [ ] **Step 4: Define schemas and validators**

```ts
export const runResultSchema = {
  $id: "https://aidd.dev/autopilot/run-result-1.json",
  type: "object", additionalProperties: false,
  required: ["schema_version", "run_id", "status", "finished_at", "artifacts"],
  properties: {
    schema_version: { const: 1 }, run_id: { type: "string", minLength: 1 },
    status: { enum: ["succeeded", "needs_info", "blocked", "failed"] },
    finished_at: { type: "string", format: "date-time" },
    artifacts: { type: "object", additionalProperties: { type: "string" } },
  },
} as const;
```

Use one Ajv instance in `validate.ts`; validators return `{ ok: true; value: T } | { ok: false; errors: string[] }` and never throw for untrusted JSON.

- [ ] **Step 5: Run unit tests and typecheck**

Run: `npm install && npm test -- --run packages/contracts/test/contracts.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit the contract foundation**

```bash
git add package.json package-lock.json tsconfig.base.json vitest.workspace.ts .gitignore packages/contracts
git commit -m "feat: add versioned autopilot artifact contracts"
```

## Task 2: Build the core state machine and durable RunRecord store

**Files:**
- Create: `packages/core/package.json`
- Create: `packages/core/src/state.ts`
- Create: `packages/core/src/run-record.ts`
- Create: `packages/core/src/file-run-store.ts`
- Create: `packages/core/src/ports.ts`
- Create: `packages/core/src/index.ts`
- Create: `packages/core/test/state.test.ts`
- Create: `packages/core/test/file-run-store.test.ts`

**Interfaces:**
- Consumes the `RunRequest` and `RunResult` types from `@aidd-autopilot/contracts`.
- Produces `RunState`, `RunRecord`, `RunStore`, `transition(record, event, now)`, and `FileRunStore`.
- `RunState` is exactly `queued | starting | running | retry_wait | collecting | succeeded | needs_info | blocked | failed`.

- [ ] **Step 1: Write transition-table tests**

```ts
it("allows a runner result to finish a collecting run", () => {
  const record = makeRecord({ state: "collecting" });
  expect(transition(record, { type: "result_received", status: "succeeded" }, now).state).toBe("succeeded");
});

it("rejects a terminal-state transition", () => {
  expect(() => transition(makeRecord({ state: "blocked" }), { type: "launch_requested" }, now)).toThrow("terminal");
});
```

- [ ] **Step 2: Run the state test and verify it fails**

Run: `npm test -- --run packages/core/test/state.test.ts`

Expected: FAIL because `transition` is not defined.

- [ ] **Step 3: Implement the pure transition table**

Implement `transition` as a total switch over `RunState` and event discriminants. Only `queued → starting`, `starting → running`, `running → collecting`, `collecting → terminal`, and retryable failure transitions to `retry_wait` are valid. Store `state_changed_at`, `attempt`, `workflow`, `runner_image_digest`, and `adapter_versions` in `RunRecord`.

- [ ] **Step 4: Write failing atomic-store tests**

```ts
it("never exposes a partial record when a write fails", async () => {
  const store = new FileRunStore(tempDir, { rename: async () => { throw new Error("disk full"); } });
  await expect(store.save(record)).rejects.toThrow("disk full");
  await expect(store.load(record.run_id)).resolves.toBeUndefined();
});
```

- [ ] **Step 5: Implement `FileRunStore` with write-then-rename**

Write JSON to `<run-id>.json.tmp`, fsync the file, rename it to `<run-id>.json`, and fsync the directory. Reject a run id containing path separators. Keep records under one controller-owned directory with mode `0700`.

- [ ] **Step 6: Run core tests and typecheck**

Run: `npm test -- --run packages/core/test/state.test.ts packages/core/test/file-run-store.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 7: Commit the core state module**

```bash
git add packages/core
git commit -m "feat: add controller state machine and run store"
```

## Task 3: Implement controller orchestration against fake ports

**Files:**
- Create: `packages/core/src/controller.ts`
- Create: `packages/core/test/controller.test.ts`
- Create: `fixtures/workflows/fake-runner.ts`

**Interfaces:**
- Consumes `RunStore` and the following ports from `ports.ts`:

```ts
export interface IssueSource {
  listQueued(): Promise<TaskRef[]>;
  fetchContext(task: TaskRef): Promise<IssueContext>;
  markRunning(task: TaskRef): Promise<void>;
  markNeedsInfo(task: TaskRef, questions: string[]): Promise<void>;
  markBlocked(task: TaskRef, message: string): Promise<void>;
  publishPullRequest(task: TaskRef, input: PullRequestInput): Promise<string>;
  markDone(task: TaskRef, pullRequestUrl: string): Promise<void>;
}
export interface RunnerLauncher { launch(requestPath: string): Promise<LaunchedRun>; collect(run: LaunchedRun): Promise<unknown>; }
```

- Produces `Controller.tick()` and `Controller.reconcile(runId)`.
- `Controller.reconcile(runId)` validates the untrusted `unknown` value returned by `RunnerLauncher.collect()` with `validateRunResult` before it performs any external action.

- [ ] **Step 1: Write controller behavior tests with in-memory ports**

```ts
it("creates a PR and then marks the issue done for a succeeded result", async () => {
  const ports = makePorts({ result: succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }) });
  await new Controller(ports).tick();
  expect(ports.issue.calls).toEqual(["markRunning", "publishPullRequest", "markDone"]);
});

it("posts questions without starting another runner", async () => {
  const ports = makePorts({ result: needsInfoResult(["対象環境は?"]) });
  await new Controller(ports).tick();
  expect(ports.issue.calls).toContain("markNeedsInfo");
  expect(ports.runner.launches).toBe(1);
});
```

- [ ] **Step 2: Run controller tests and verify they fail**

Run: `npm test -- --run packages/core/test/controller.test.ts`

Expected: FAIL because `Controller` does not exist.

- [ ] **Step 3: Implement one-tick orchestration and idempotency keys**

`tick()` fetches at most one queued task, creates a request artifact, persists `starting`, marks the Issue running, launches the runner, and persists `running`. `reconcile()` validates an untrusted result before any external action. PR creation uses `run_id` as the idempotency key; after a crash, an existing recorded PR URL is reused instead of creating a duplicate PR.

- [ ] **Step 4: Add failure and retry tests**

Test GitHub timeout before `markRunning`, runner launch timeout after request persistence, invalid result schema, and retryable model failure. The expected terminal external calls are respectively none, `markBlocked`, `markBlocked`, and none while state becomes `retry_wait`.

- [ ] **Step 5: Run tests and typecheck**

Run: `npm test -- --run packages/core/test/controller.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit controller orchestration**

```bash
git add packages/core fixtures/workflows/fake-runner.ts
git commit -m "feat: orchestrate runs through controller ports"
```

## Task 4: Implement the runner protocol and a workflow-neutral artifact writer

**Files:**
- Create: `packages/runner/package.json`
- Create: `packages/runner/src/artifact-store.ts`
- Create: `packages/runner/src/runner.ts`
- Create: `packages/runner/src/cli.ts`
- Create: `packages/runner/src/index.ts`
- Create: `packages/runner/test/runner.test.ts`
- Create: `packages/runner/test/artifact-store.test.ts`

**Interfaces:**
- Consumes `RunRequest` and `RunResult` from contracts.
- Produces `Runner.execute(requestPath)` and `ArtifactStore.appendEvent(event)`.
- `Runner` は workflow 子プロセスだけを起動し、標準出力の検証済みevent / resultを artifact に記録する。`result.json` のfinalizeはRunnerだけが一度実行し、workflowにはそのcapabilityを公開しない。

- [ ] **Step 1: Write runner isolation tests**

```ts
it("returns blocked when the workflow emits an invalid result", async () => {
  const result = await new Runner(invalidWorkflowProcess).execute(requestPath);
  expect(result.status).toBe("blocked");
  expect(result.failure?.code).toBe("invalid_workflow_result");
});

it("writes events before the immutable result", async () => {
  await runner.execute(requestPath);
  expect(readEvents(tempDir)).toHaveLength(2);
  expect(readResult(tempDir).status).toBe("succeeded");
});
```

- [ ] **Step 2: Run runner tests and verify they fail**

Run: `npm test -- --run packages/runner/test/runner.test.ts`

Expected: FAIL because the runner package does not exist.

- [ ] **Step 3: Implement artifact validation and immutable finalization**

The runner reads and validates `request.json`, starts one workflow child process without disclosing `workspace.artifact_dir` through stdin, cwd, environment, or argv, validates its versioned JSON Lines event/result output, appends valid events to `events.ndjson`, publishes `manifest.<sha256>.json` without clobbering, and atomically publishes `result.json` exactly once as the commit marker. The result pins the manifest file and SHA-256. Non-JSON output, invalid events/results, a missing or duplicate result, output after the result, non-zero exit, and wall-clock timeout all finalize a schema-valid blocked result. A competing `result.json` causes `EEXIST`; the existing manifest/result pair is never overwritten. The artifact root is an owner-only directory created by the controller; the runner retains its `lstat`/`realpath` identity checks.

- [ ] **Step 4: Add runner CLI and test its exit codes**

`node packages/runner/dist/cli.js --request <path>` exits `0` only for a valid finalized result, `2` for invalid request input, and `3` for an invalid workflow result. Test each exit code with a temporary fixture directory.

- [ ] **Step 5: Run tests and typecheck**

Run: `npm test -- --run packages/runner/test && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit the runner protocol**

```bash
git add packages/runner
git commit -m "feat: add isolated runner artifact protocol"
```

## Task 5: Move the aidd workflow into a workflow package

**Files:**
- Create: `packages/workflow-aidd/package.json`
- Create: `packages/workflow-aidd/src/workflow.ts`
- Create: `packages/workflow-aidd/src/claude-executor.ts`
- Create: `packages/workflow-aidd/src/review-disposition.ts`
- Create: `packages/workflow-aidd/src/index.ts`
- Create: `packages/workflow-aidd/assets/prompts/*.md`
- Create: `packages/workflow-aidd/test/workflow.test.ts`
- Create: `packages/workflow-aidd/test/review-disposition.test.ts`
- Copy then modify: `pipeline/prompts/triage.md`, `pipeline/prompts/design-*.md`, `pipeline/prompts/implement.md`, `pipeline/prompts/verify.md`, `pipeline/prompts/review.md`

**Interfaces:**
- Consumes the runner's version 1 stdin/stdout protocol and `ModelExecutor`:

```ts
export interface ModelExecutor {
  execute(input: { phase: string; prompt: string; cwd: string; maxTurns: number }): Promise<ModelExecution>;
}
```

- Produces an executable `aiddWorkflow(request, emitEvent)` plus a process entrypoint that reads one artifact-path-redacted request from stdin and emits version 1 event/result JSON Lines. Also produces a `ReviewDisposition` list with `fixed | deferred | rejected` status, evidence, rationale, and optional tracking URL.

- [ ] **Step 1: Write failing workflow tests with a scripted executor**

```ts
it("stops at needs_info without entering implementation", async () => {
  const executor = scriptedExecutor({ triage: json({ ambiguous: true, questions: ["確認事項"], size: "S", summary: "x" }) });
  const result = await aiddWorkflow(request(executor), emitEvent);
  expect(result.status).toBe("needs_info");
  expect(executor.phases).toEqual(["triage"]);
});

it("records each review finding disposition", () => {
  expect(validateDisposition({ finding_id: "r1", status: "deferred", rationale: "ADR-12", tracking_url: "https://example.test/issues/1" })).toBe(true);
});
```

- [ ] **Step 2: Run workflow tests and verify they fail**

Run: `npm test -- --run packages/workflow-aidd/test/workflow.test.ts`

Expected: FAIL because `aiddWorkflow` and its protocol entrypoint are not defined.

- [ ] **Step 3: Implement phase orchestration with hard limits**

Preserve the current behavior: S skips design; M/L run design generation plus at most three reviews and two fixes; verification has at most three attempts. Move the limits into TypeScript, not prompts. Every phase produces a schema-validated artifact. The workflow emits `needs_info`, `blocked`, or a succeeded result containing branch and PR metadata; it never invokes GitHub Issue or PR APIs.

- [ ] **Step 4: Implement Claude Code executor and structured review disposition**

The executor runs `claude -p --output-format json --max-turns <n>` with a prompt header; it classifies authentication and rate-limit failures as typed errors. Review output must contain a disposition for every finding. `deferred` requires both rationale and tracking URL; `rejected` requires rationale; `fixed` requires one or more test or check references.

- [ ] **Step 5: Run workflow tests and typecheck**

Run: `npm test -- --run packages/workflow-aidd/test && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit the workflow package**

```bash
git add packages/workflow-aidd
git commit -m "feat: move aidd pipeline into workflow package"
```

## Task 6: Add GitHub and Docker production adapters

**Files:**
- Create: `packages/adapter-github/package.json`
- Create: `packages/adapter-github/src/github-issue-source.ts`
- Create: `packages/adapter-github/src/github-client.ts`
- Create: `packages/adapter-github/test/github-issue-source.test.ts`
- Create: `packages/platform-docker/package.json`
- Create: `packages/platform-docker/src/docker-launcher.ts`
- Create: `packages/platform-docker/src/egress-proxy.ts`
- Create: `packages/platform-docker/test/docker-launcher.test.ts`
- Modify: `image/Dockerfile`
- Create: `image/vendor/aidd/`
- Create: `image/vendor/superpowers/`
- Modify: `scripts/build-image.sh`

**Interfaces:**
- Consumes `IssueSource` and `RunnerLauncher` ports from core.
- Produces `GitHubIssueSource` and `DockerRunnerLauncher`.
- `GitHubIssueSource.publishPullRequest` is the only initial code path that calls the GitHub PR creation API.

- [ ] **Step 1: Write GitHub adapter tests against a mocked HTTP transport**

```ts
it("removes all prior aidd state labels before marking running", async () => {
  await adapter.markRunning(task);
  expect(http.requests).toContainEqual(expect.objectContaining({ method: "PATCH", body: expect.objectContaining({ labels: ["aidd:running"] }) }));
});

it("creates a PR once when the idempotency marker already exists", async () => {
  await adapter.publishPullRequest(task, input);
  await adapter.publishPullRequest(task, input);
  expect(http.createPullRequestCalls).toBe(1);
});
```

- [ ] **Step 2: Run GitHub adapter tests and verify they fail**

Run: `npm test -- --run packages/adapter-github/test/github-issue-source.test.ts`

Expected: FAIL because the adapter package does not exist.

- [ ] **Step 3: Implement GitHub adapter with controller-only capabilities**

Use Octokit with an injected request transport. Fetch Issue title/body/comments, transition labels atomically through GitHub's label replacement operation, post marker-tagged comments, and create a PR from runner-provided branch/title/body. Persist the PR URL in `RunRecord` before marking the Issue done.

- [ ] **Step 4: Write Docker launcher tests using an injected command runner**

```ts
it("starts the runner on the internal network with value-less secret env names", async () => {
  await launcher.launch(requestPath);
  expect(commands[0]).toContain("--network");
  expect(commands[0]).toContain("aidd-autopilot-egress");
  expect(commands[0]).toContain("-e");
  expect(commands[0]).not.toContain(process.env.GH_TOKEN);
});
```

- [ ] **Step 5: Implement Docker launcher and reproducible image build**

Keep the internal network and squid allowlist model. Mount only the run artifact directory and the target work directory. Pass GitHub and model credentials by environment variable name, never in argv. Replace marketplace installation in `image/Dockerfile` with fixed-commit vendor directories; record each source commit in `image/vendor/LOCK.json`. Make `scripts/build-image.sh` build from that lock file and tag the resulting digest in controller configuration.

- [ ] **Step 6: Run adapter tests, image build, and typecheck**

Run: `npm test -- --run packages/adapter-github/test packages/platform-docker/test && npm run typecheck && scripts/build-image.sh`

Expected: PASS; Docker image builds without network access to plugin marketplaces.

- [ ] **Step 7: Commit production adapters**

```bash
git add packages/adapter-github packages/platform-docker image scripts/build-image.sh
git commit -m "feat: add GitHub and Docker adapters"
```

## Task 7: Compose the controller, shadow the legacy pipeline, and cut over

**Files:**
- Create: `apps/controller/package.json`
- Create: `apps/controller/src/main.ts`
- Create: `apps/controller/src/config.ts`
- Create: `apps/controller/src/launchd-tick.ts`
- Create: `apps/controller/test/main.test.ts`
- Create: `tests/e2e/controller-runner.test.ts`
- Create: `tests/e2e/fixtures/clear-s.json`
- Create: `tests/e2e/fixtures/ambiguous-s.json`
- Create: `tests/e2e/fixtures/design-blocked-m.json`
- Create: `tests/e2e/fixtures/runner-crash.json`
- Modify: `launchd/com.aidd-autopilot.watcher.plist.template`
- Modify: `README.md`
- Modify: `CLAUDE.md`
- Move: `bin/aidd-autopilot` to `legacy/bin/aidd-autopilot`
- Move: `lib/`, `pipeline/`, and existing `tests/*.bats` to `legacy/`

**Interfaces:**
- Consumes all production adapters, `Controller`, and the aidd workflow process entrypoint.
- Produces `aidd-autopilot controller tick`, `aidd-autopilot controller status`, and `aidd-autopilot controller dry-run` CLI commands.

- [ ] **Step 1: Write e2e tests using fixture adapters**

```ts
it.each(["clear-s", "ambiguous-s", "design-blocked-m", "runner-crash"])("reaches the expected terminal result for %s", async (fixture) => {
  const system = await fixtureSystem(fixture);
  await system.controller.tick();
  expect(system.issue.visibleState()).toBe(system.expectedIssueState);
  expect(system.runStore.latest()?.state).toBe(system.expectedRunState);
});
```

- [ ] **Step 2: Run e2e tests and verify they fail**

Run: `npm run test:e2e -- --run tests/e2e/controller-runner.test.ts`

Expected: FAIL because the composition root and fixtures do not exist.

- [ ] **Step 3: Implement configuration and composition root**

`config.ts` validates a `config.json` with filesystem mode `0600`, requires controller GitHub credentials and runner credentials separately, validates Docker image digest syntax, and refuses `egress: "open"` unless an explicit `allow_open_egress: true` is set. `main.ts` composes the ports and accepts `tick`, `status`, and `dry-run` commands.

- [ ] **Step 4: Implement launchd adapter and shadow mode**

The launchd plist calls `node <controller-dist>/main.js tick`. In shadow mode, controller writes request, events, and predicted terminal result but does not change labels, push branches, or create PRs. Add a comparison command that reads legacy artifacts and reports mismatches in terminal status, PR body, and total cost.

- [ ] **Step 5: Run migration verification**

Run: `npm test && npm run typecheck && npm run test:e2e && bats legacy/tests/*.bats`

Expected: PASS. Run all four fixtures in legacy dry-run and controller shadow mode; accept cutover only when every fixture has equal terminal status and equivalent validation summary.

- [ ] **Step 6: Switch production commands and retain rollback path**

Update README and launchd installation to point to `aidd-autopilot controller`. Keep `legacy/bin/aidd-autopilot` executable and document `aidd-autopilot legacy poll` as the rollback command. Do not delete legacy code in this task.

- [ ] **Step 7: Commit the cutover-ready controller**

```bash
git add apps/controller tests/e2e launchd README.md CLAUDE.md legacy
git commit -m "feat: compose modular autopilot controller"
```

## Task 8: Prove production readiness and remove the legacy implementation

**Files:**
- Modify: `README.md`
- Modify: `CLAUDE.md`
- Modify: `docs/superpowers/specs/2026-07-31-modular-core-design.md`
- Create: `docs/verification/2026-07-31-modular-core-cutover.md`
- Delete: `legacy/`
- Delete: legacy-specific Bats dependencies and scripts from root configuration

**Interfaces:**
- Consumes all prior packages and the fixture suite.
- Produces a documented release gate and a repository with one production execution path.

- [ ] **Step 1: Write a failing release-gate test**

```ts
it("rejects a production config whose runner image is not digest pinned", () => {
  expect(() => loadConfig({ image: "aidd-runner:latest" })).toThrow("digest");
});
```

- [ ] **Step 2: Run the release-gate test and verify it fails**

Run: `npm test -- --run apps/controller/test/main.test.ts`

Expected: FAIL until digest pin enforcement is present in the shipped configuration path.

- [ ] **Step 3: Enforce release gates and execute a real private-fixture smoke run**

Require a digest-pinned runner image, allowlist egress, protected target branch, and a non-empty controller audit directory. Run one clear S Issue and one ambiguous Issue in a private fixture repository. Record run IDs, image digest, workflow version, resulting labels, PR URL or question comment URL, and artifact manifest checksums in the verification document.

- [ ] **Step 4: Remove the legacy implementation only after the recorded smoke run passes**

Delete `legacy/` and Bats configuration after the verification document contains both successful runs and `npm test`, `npm run typecheck`, and `npm run test:e2e` are green. Update README and CLAUDE.md so no command refers to legacy behavior.

- [ ] **Step 5: Run the final verification suite**

Run: `npm test && npm run typecheck && npm run test:e2e && git diff --check`

Expected: PASS with no legacy files or commands remaining.

- [ ] **Step 6: Commit the completed migration**

```bash
git add -A
git commit -m "refactor: complete modular autopilot migration"
```

## Plan self-review

- Spec coverage: contracts (Task 1), durable controller state and retries (Tasks 2–3), runner isolation (Task 4), workflow and review disposition (Task 5), GitHub/Docker/Claude initial adapters and vendor pinning (Task 6), launchd and migration (Task 7), cutover and rollback removal (Task 8).
- Tests: every task starts with a failing focused test, then runs unit or e2e verification. Task 8 includes the required private-fixture smoke run.
- Rollback: Task 7 retains the legacy command until Task 8 records a successful private-fixture run. Workflow version and image digest remain in every RunRecord.
- External dependencies: GitHub API and a fine-grained token, Docker / OrbStack, Claude Code credentials, and a private fixture repository are the only required external resources.
