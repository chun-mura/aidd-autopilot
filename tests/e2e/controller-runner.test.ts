import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  Controller,
  type IssueContext,
  type IssueSource,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunStore,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ControllerConfig } from "../../apps/controller/src/config.js";
import { assertCutoverApproved, CUTOVER_FIXTURES, verifyCutover } from "../../apps/controller/src/cutover-verifier.js";
import { compareArtifacts } from "../../apps/controller/src/main.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface Fixture {
  result?: RunResult;
  runner_crash?: boolean;
  expected_issue_state: string;
  expected_run_state: RunRecord["state"];
}

describe("controller-to-runner migration fixtures", () => {
  it.each(["clear-s", "ambiguous-s", "design-blocked-m", "runner-crash"])(
    "reaches the expected terminal result for %s",
    async (fixtureName) => {
      const system = await fixtureSystem(fixtureName);

      await system.controller.tick();

      expect(system.issue.visibleState()).toBe(system.expectedIssueState);
      expect(system.runStore.latest()?.state).toBe(system.expectedRunState);
    },
  );
});

describe("hard cutover verification", () => {
  it("runs all four fixtures through both Docker entrypoints before approving the configured images", async () => {
    const fixture = await cutoverFixture();

    const approval = await verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
      compareArtifacts,
      environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
      now: () => new Date("2026-08-01T12:00:00.000Z"),
    });

    expect(approval.fixtures.map(({ name }) => name)).toEqual(CUTOVER_FIXTURES);
    expect(approval.fixtures.every(({ equal }) => equal)).toBe(true);
    expect(approval.runner_image).toBe(fixture.config.runnerImage);
    expect(approval.legacy_image).toBe(fixture.legacyImage);
    expect(approval.comparison_contract_version).toBe(1);
    await expect(assertCutoverApproved(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
    })).resolves.toMatchObject({ schema_version: 1 });
    expect((await stat(join(fixture.config.dataDirectory, "cutover-approved.json"))).mode & 0o777).toBe(0o600);

    const invocations = await readFile(fixture.dockerLog, "utf8");
    for (const name of CUTOVER_FIXTURES) expect(invocations).toContain(`AIDD_CUTOVER_FIXTURE=${name}`);
    expect(invocations.match(/--request \/work\/artifacts\/request.json/g)).toHaveLength(4);
    expect(invocations.match(/sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/g)).toHaveLength(4);
  }, 15_000);

  it("invalidates approval when the configured legacy image or fixture suite identity changes", async () => {
    const fixture = await cutoverFixture();
    const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
    await verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot,
      compareArtifacts,
      environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
    });
    await writeFile(fixture.legacyConfig, `${JSON.stringify({ image: `sha256:${"c".repeat(64)}` })}\n`, { mode: 0o600 });

    await expect(assertCutoverApproved(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot,
    })).rejects.toThrow("legacy image");

    await writeFile(fixture.legacyConfig, `${JSON.stringify({ image: fixture.legacyImage })}\n`, { mode: 0o600 });
    const approvalPath = join(fixture.config.dataDirectory, "cutover-approved.json");
    const approval = JSON.parse(await readFile(approvalPath, "utf8")) as Record<string, unknown>;
    approval.fixture_suite_sha256 = `sha256:${"0".repeat(64)}`;
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, { mode: 0o600 });

    await expect(assertCutoverApproved(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot,
    })).rejects.toThrow("fixture suite");

    await verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot,
      compareArtifacts,
      environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
    });
    const contractApproval = JSON.parse(await readFile(approvalPath, "utf8")) as Record<string, unknown>;
    contractApproval.comparison_contract_version = 2;
    await writeFile(approvalPath, `${JSON.stringify(contractApproval)}\n`, { mode: 0o600 });
    await expect(assertCutoverApproved(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot,
    })).rejects.toThrow("valid cutover approval");
  }, 15_000);

  it("refuses approval when any fixture comparison differs", async () => {
    const fixture = await cutoverFixture();

    await expect(verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
      compareArtifacts,
      environment: {
        ...process.env,
        CUTOVER_DOCKER_LOG: fixture.dockerLog,
        CUTOVER_FORCE_MISMATCH: "1",
      },
    })).rejects.toThrow("clear-s");

    await expect(assertCutoverApproved(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
    })).rejects.toThrow("cutover approval");
  });

  it("refuses approval when both pipelines agree on the wrong fixture outcome", async () => {
    const fixture = await cutoverFixture();

    await expect(verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
      compareArtifacts,
      environment: {
        ...process.env,
        CUTOVER_DOCKER_LOG: fixture.dockerLog,
        CUTOVER_FORCE_ALL_BLOCKED: "1",
      },
    })).rejects.toThrow("expected outcome");
  });

  it("refuses approval when the modular runner exits without its durable result", async () => {
    const fixture = await cutoverFixture();

    await expect(verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
      compareArtifacts,
      environment: {
        ...process.env,
        CUTOVER_DOCKER_LOG: fixture.dockerLog,
        CUTOVER_SKIP_CONTROLLER_RESULT: "1",
      },
    })).rejects.toThrow("durable result");
  });

  it("initializes and commits fixture repositories without host global Git hooks", async () => {
    const fixture = await cutoverFixture();
    const root = join(fixture.config.dataDirectory, "host-git-template-test");
    const template = join(root, "template");
    const hooks = join(root, "hooks");
    const globalConfig = join(root, "gitconfig");
    await mkdir(join(template, "hooks"), { recursive: true });
    await mkdir(hooks, { recursive: true });
    await writeFile(join(template, "hooks", "prepare-commit-msg"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    await writeFile(join(hooks, "prepare-commit-msg"), "#!/bin/sh\nexit 98\n", { mode: 0o700 });
    await writeFile(globalConfig, `[init]\n\ttemplateDir = ${template}\n[core]\n\thooksPath = ${hooks}\n`, { mode: 0o600 });
    const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      await verifyCutover(fixture.config, {
        legacyConfigPath: fixture.legacyConfig,
        repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
        compareArtifacts,
        environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
      });
    } finally {
      if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    }

    const verificationIds = await readdir(join(fixture.config.dataDirectory, "cutover-verification"));
    expect(verificationIds).toHaveLength(1);
    for (const workspace of ["controller-workspace", "legacy-workspace"] as const) {
      const hook = join(fixture.config.dataDirectory, "cutover-verification", verificationIds[0]!, "clear-s", workspace, ".git", "hooks", "prepare-commit-msg");
      await expect(stat(hook)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 15_000);

  it("isolates concurrent verification workspaces and serializes approval publication", async () => {
    const fixture = await cutoverFixture();
    const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
    const secondConfig = { ...fixture.config, runnerImage: `sha256:${"c".repeat(64)}` };

    const approvals = await Promise.all([
      verifyCutover(fixture.config, {
        legacyConfigPath: fixture.legacyConfig,
        repositoryRoot,
        compareArtifacts,
        environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
      }),
      verifyCutover(secondConfig, {
        legacyConfigPath: fixture.legacyConfig,
        repositoryRoot,
        compareArtifacts,
        environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
      }),
    ]);

    expect(new Set(approvals.map(({ runner_image }) => runner_image))).toEqual(new Set([
      fixture.config.runnerImage,
      secondConfig.runnerImage,
    ]));
    const published = JSON.parse(await readFile(join(fixture.config.dataDirectory, "cutover-approved.json"), "utf8")) as Record<string, unknown>;
    expect([fixture.config.runnerImage, secondConfig.runnerImage]).toContain(published.runner_image);
    await expect(stat(join(fixture.config.dataDirectory, "cutover-approval.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  it("reclaims an approval publication lock only after its owner process is dead", async () => {
    const fixture = await cutoverFixture();
    const lock = join(fixture.config.dataDirectory, "cutover-approval.lock");
    await mkdir(lock, { recursive: true, mode: 0o700 });
    await writeFile(join(lock, "owner.json"), JSON.stringify({
      pid: 999_999,
      token: "dead-verifier",
      created_at: "2026-08-01T00:00:00.000Z",
      process_started_at: "dead-process",
    }), { mode: 0o600 });

    await expect(verifyCutover(fixture.config, {
      legacyConfigPath: fixture.legacyConfig,
      repositoryRoot: fileURLToPath(new URL("../..", import.meta.url)),
      compareArtifacts,
      environment: { ...process.env, CUTOVER_DOCKER_LOG: fixture.dockerLog },
    })).resolves.toMatchObject({ runner_image: fixture.config.runnerImage });
  }, 15_000);
});

async function cutoverFixture(): Promise<{
  config: ControllerConfig;
  legacyConfig: string;
  legacyImage: string;
  dockerLog: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "aidd-cutover-e2e-"));
  temporaryDirectories.push(root);
  const runtime = join(root, "docker");
  const dockerLog = join(root, "docker.log");
  const legacyConfig = join(root, "legacy.json");
  const legacyImage = `sha256:${"b".repeat(64)}`;
  await writeFile(legacyConfig, `${JSON.stringify({ image: legacyImage })}\n`, { mode: 0o600 });
  await chmod(legacyConfig, 0o600);
  await writeFile(runtime, `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "$CUTOVER_DOCKER_LOG"
fixture=""
artifacts=""
kind="legacy"
for argument in "$@"; do
  case "$argument" in
    AIDD_CUTOVER_FIXTURE=*) fixture="\${argument#*=}" ;;
    *:/work/artifacts) artifacts="\${argument%:/work/artifacts}" ;;
    sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc) kind="controller" ;;
  esac
done
[ -n "$fixture" ] && [ -n "$artifacts" ]
mkdir -p "$artifacts"
case "$fixture" in
  clear-s)
    status="succeeded"; legacy_status="aidd:done"; summary="pass"; cost="1"; legacy_exit="0"
    body='Closes #1

## 変更内容
fixture summary

## パイプライン情報
- 規模判定: S

- 検証: pass
- 自己検収: clean

🤖 Generated by aidd-autopilot'
    body="$body"$'\\n'
    ;;
  ambiguous-s) status="needs_info"; legacy_status="aidd:needs-info"; summary="needs_info"; cost="0.25"; body=""; legacy_exit="0" ;;
  design-blocked-m) status="blocked"; legacy_status="aidd:blocked"; summary="blocked"; cost="1.75"; body=""; legacy_exit="1" ;;
  runner-crash) status="blocked"; legacy_status="aidd:blocked"; summary="blocked"; cost="0"; body=""; legacy_exit="70" ;;
  *) exit 64 ;;
esac
[ "\${CUTOVER_FORCE_ALL_BLOCKED:-0}" != "1" ] || { status="blocked"; legacy_status="aidd:blocked"; summary="blocked"; cost="0"; body=""; legacy_exit="0"; }
if [ "$kind" = "controller" ]; then
  [ "\${CUTOVER_SKIP_CONTROLLER_RESULT:-0}" != "1" ] || exit 0
  [ "\${CUTOVER_FORCE_MISMATCH:-0}" != "1" ] || { [ "$fixture" != "clear-s" ] || summary="mismatch"; }
  jq -n --arg run_id "cutover-$fixture-controller" --arg status "$status" --arg body "$body" --arg cost "$cost" --arg summary "$summary" \
    '{schema_version:1,run_id:$run_id,status:$status,finished_at:"2026-08-01T00:00:00.000Z",artifacts:({total_cost:$cost,validation_summary:$summary} + (if $body == "" then {} else {pr_body:$body} end))}' \
    > "$artifacts/result.json"
else
  printf '%s\\n' "$legacy_status" > "$artifacts/FINALIZED"
  printf '{"total_usd":%s}\\n' "$cost" > "$artifacts/usage.json"
  [ -z "$body" ] || printf '%s' "$body" > "$artifacts/pr_body.md"
  [ "$summary" != "pass" ] || printf '{"status":"pass","details":"pass"}\\n' > "$artifacts/verify_result.json"
  exit "$legacy_exit"
fi
`);
  await chmod(runtime, 0o700);
  const config: ControllerConfig = {
    repositories: ["owner/repo"],
    controllerGithubToken: "controller-token",
    runnerGithubToken: "runner-token",
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(root, "source") },
    dataDirectory: join(root, "data"),
    egress: "allowlist",
    egressAllowlist: [],
    proxyImage: "proxy:latest",
    containerRuntime: runtime,
    containerMemory: "1g",
    containerPidsLimit: 64,
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
  };
  return { config, legacyConfig, legacyImage, dockerLog };
}

async function fixtureSystem(name: string) {
  const fixturePath = fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url));
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as Fixture;
  const issue = new FixtureIssue();
  const runStore = new FixtureRunStore();
  const controller = new Controller({
    issue,
    runner: new FixtureRunner(fixture),
    store: runStore,
    artifacts: new FixtureArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    adapterVersions: { issue: "fixture-1", runner: "fixture-1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    workspace: (_task, runId) => ({ branch: "aidd/issue-1", artifact_dir: `/artifacts/${runId}` }),
    createRunId: () => "run-1",
    now: () => new Date("2026-08-01T00:00:00.000Z"),
  });
  return {
    controller,
    issue,
    runStore,
    expectedIssueState: fixture.expected_issue_state,
    expectedRunState: fixture.expected_run_state,
  };
}

class FixtureIssue implements IssueSource {
  private state = "queued";
  private readonly task: TaskRef = { provider: "github", repository: "owner/repo", issue_number: 1 };
  visibleState(): string { return this.state; }
  async listQueued(): Promise<TaskRef[]> { return [this.task]; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "fixture", body: "fixture", comments: [] }; }
  async markRunning(): Promise<void> { this.state = "running"; }
  async markQueued(): Promise<void> { this.state = "queued"; }
  async markNeedsInfo(): Promise<void> { this.state = "needs_info"; }
  async markBlocked(): Promise<void> { this.state = "blocked"; }
  async publishPullRequest(_task: TaskRef, _input: PullRequestInput): Promise<string> { return "https://example.test/pr/1"; }
  async markDone(): Promise<void> { this.state = "succeeded"; }
}

class FixtureRunStore implements RunStore {
  private readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return this.records.get(runId); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
  latest(): RunRecord | undefined { return [...this.records.values()].at(-1); }
}

class FixtureArtifacts implements RunArtifacts {
  async writeRequest(request: RunRequest): Promise<string> { return `/artifacts/${request.run_id}/request.json`; }
  async readResult(): Promise<unknown> { return undefined; }
  async writeResult(): Promise<void> {}
}

class FixtureRunner implements RunnerLauncher {
  constructor(private readonly fixture: Fixture) {}
  async launch(): Promise<{ run_id: string }> { return { run_id: "run-1" }; }
  async collect(): Promise<unknown> {
    if (this.fixture.runner_crash === true) throw new Error("Runner exited without a readable result: run-1");
    return this.fixture.result;
  }
  async cleanup(): Promise<void> {}
}
