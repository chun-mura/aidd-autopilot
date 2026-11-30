import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRecord } from "@aidd-autopilot/core";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { testGitHubAppKeyPath } from "../../../fixtures/github-app.js";
import { loadConfig, type ControllerConfig } from "../src/config.js";
import { parseCostArguments } from "../src/cost-report.js";
import { runCli } from "../src/main.js";

// Period budgets at the controller boundary: the host config, `controller cost`, and the budget lines of `controller status`.

const NOW = new Date("2026-11-30T12:00:00.000Z");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("budgets configuration", () => {
  it("is absent by default and reads overall and per-repository caps", async () => {
    expect(await loadConfig(await configFile())).not.toHaveProperty("budgets");
    await expect(loadConfig(await configFile({ budgets: { daily_usd: 10, per_repository: { "owner/repo": { monthly_usd: 50 } } } })))
      .resolves.toMatchObject({ budgets: { daily_usd: 10, per_repository: { "owner/repo": { monthly_usd: 50 } } } });
  });

  it.each([
    [{ daily_usd: -1 }, "budgets.daily_usd must be a non-negative number"],
    [{ weekly_usd: 1 }, "budgets has unknown key: weekly_usd"],
    [{ per_repository: { "other/repo": { daily_usd: 1 } } }, "budgets.per_repository names an unconfigured repository: other/repo"],
    [{ per_repository: { "owner/repo": { daily_usd: "1" } } }, "budgets.per_repository.owner/repo.daily_usd must be a non-negative number"],
  ])("rejects %j", async (budgets, message) => {
    await expect(loadConfig(await configFile({ budgets }))).rejects.toThrow(message);
  });

  it("reads the automation caps and the host's automation bounds, with defaults", async () => {
    await expect(loadConfig(await configFile())).resolves.toMatchObject({ automationMaxFiresPerHour: 4, automationMaxConcurrent: 2, catchUpWindowMinutes: 60 });
    await expect(loadConfig(await configFile({
      budgets: { automation: { daily_usd: 3 } },
      automation_max_fires_per_hour: 2,
      automation_max_concurrent: 1,
      catch_up_window_minutes: 180,
    }))).resolves.toMatchObject({
      budgets: { per_repository: {}, automation: { daily_usd: 3 } },
      automationMaxFiresPerHour: 2,
      automationMaxConcurrent: 1,
      catchUpWindowMinutes: 180,
    });
  });

  it.each([
    [{ budgets: { automation: { hourly_usd: 1 } } }, "budgets.automation has unknown key: hourly_usd"],
    [{ automation_max_fires_per_hour: 13 }, "automation_max_fires_per_hour must be an integer from 1 to 12"],
    [{ automation_max_concurrent: 0 }, "automation_max_concurrent must be an integer from 1 to 5"],
    [{ catch_up_window_minutes: 1.5 }, "catch_up_window_minutes must be an integer from 1 to 1440"],
  ])("rejects automation setting %j", async (overrides, message) => {
    await expect(loadConfig(await configFile(overrides))).rejects.toThrow(message);
  });
});

describe("controller cost", () => {
  it("defaults to the current UTC month by day and reads --since, --until, --by, and --json", () => {
    expect(parseCostArguments([], NOW)).toEqual({ since: new Date("2026-11-01T00:00:00.000Z"), until: NOW, by: "day", json: false });
    expect(parseCostArguments(["--since", "7d", "--by", "repository", "--json"], NOW))
      .toEqual({ since: new Date("2026-11-23T12:00:00.000Z"), until: NOW, by: "repository", json: true });
    expect(parseCostArguments(["--by", "week"], NOW)).toBeUndefined();
    expect(parseCostArguments(["--since", "2026-12-01"], NOW)).toBeUndefined();
    expect(parseCostArguments(["--json", "--json"], NOW)).toBeUndefined();
  });

  it("prints spending by repository, charged to the dispatch time, with reservations of unfinished runs", async () => {
    const root = await seed();
    const output = await run(root, ["cost", "--by", "repository", "--json"]);

    expect(output.exitCode).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      schema_version: 1,
      window: { since: "2026-11-01T00:00:00.000Z", until: "2026-11-30T12:00:00.000Z", basis: "started_at" },
      by: "repository",
      rows: [
        { key: "o/a", runs: 2, spent_usd: 3.5, reserved_usd: 4 },
        { key: "o/b", runs: 1, spent_usd: 2, reserved_usd: 0 },
      ],
      total: { key: "total", runs: 3, spent_usd: 5.5, reserved_usd: 4 },
    });
  });

  it("renders a table by day", async () => {
    const root = await seed();
    const output = await run(root, ["cost"]);

    expect(output.stdout).toContain("| 2026-11-29 | 1 | $2.00 | $0.00 |");
    expect(output.stdout).toContain("| 2026-11-30 | 2 | $3.50 | $4.00 |");
    expect(output.stdout).toContain("| 合計 | 3 | $5.50 | $4.00 |");
  });

  it("prints usage for invalid arguments", async () => {
    const output = await run(await seed(), ["cost", "--by", "week"]);
    expect(output.exitCode).toBe(2);
    expect(output.stderr).toContain("cost [--since");
  });
});

describe("controller status budgets", () => {
  it("shows that the daily cap holds dispatch", async () => {
    const root = await seed();
    const output = await run(root, ["status"], { budgets: { daily_usd: 9, per_repository: { "o/b": { monthly_usd: 100 } } } });

    expect(output.stdout).toContain("予算 daily 2026-11-30: 使用 $3.50 + 予約 $4.00 / 上限 $9.00 (残り $1.50)");
    expect(output.stdout).toContain("予算 o/b monthly 2026-11: 使用 $2.00 + 予約 $0.00 / 上限 $100.00 (残り $98.00)");

    const capped = await run(root, ["status"], { budgets: { daily_usd: 7.6, per_repository: {} } });
    expect(capped.stdout).toContain("(残り $0.10) budget_cap reached: daily");
  });
});

async function seed(): Promise<string> {
  const root = await temporaryDirectory("aidd-budget-");
  const runs = join(root, "production", "runs");
  await mkdir(runs, { recursive: true });
  const write = (record: Partial<RunRecord> & { run_id: string; repository: string }) => {
    const { repository, ...rest } = record;
    return writeFile(join(runs, `${record.run_id}.json`), JSON.stringify({
      attempt: 1,
      workflow: { id: "aidd", version: "1" },
      runner_image_digest: `sha256:${"a".repeat(64)}`,
      adapter_versions: {},
      request: { task: { provider: "github", repository, issue_number: 1 }, limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 } },
      task_limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 },
      ...rest,
    }));
  };
  // Dispatched yesterday, finished today: charged to yesterday.
  await write({ run_id: "b-1", repository: "o/b", state: "succeeded", started_at: "2026-11-29T23:00:00.000Z", state_changed_at: "2026-11-30T01:00:00.000Z", consumed_usd: 2 });
  await write({ run_id: "a-1", repository: "o/a", state: "blocked", started_at: "2026-11-30T01:00:00.000Z", state_changed_at: "2026-11-30T02:00:00.000Z", consumed_usd: 2.5 });
  // Still running: 1 spent, 4 of its 5 reserved.
  await write({ run_id: "a-2", repository: "o/a", state: "running", started_at: "2026-11-30T03:00:00.000Z", state_changed_at: "2026-11-30T03:00:00.000Z", consumed_usd: 1 });
  return root;
}

async function run(root: string, arguments_: string[], extra: Partial<ControllerConfig> = {}) {
  const stdout = captured();
  const stderr = captured();
  const config = {
    repositories: ["o/a", "o/b"],
    dataDirectory: root,
    containerRuntime: process.execPath,
    maxArtifactBytes: 64 * 1024 * 1024,
    maxBundleBytes: 512 * 1024 * 1024,
    maxArtifactFiles: 2000,
    ...extra,
  } as unknown as ControllerConfig;
  const exitCode = await runCli(arguments_, {
    load: async () => config,
    compose: () => ({ controller: {} as never, repositoryConfigs: fixedRepositoryConfigs(["o/a", "o/b"]), pullRequestPolicy: {} as never, stateDirectory: join(root, "production", "runs") }),
    verifyImages: async () => { throw new Error("not checked here"); },
    hostResources: async () => ({ cpus: 64, memoryBytes: 1024 ** 4 }),
    stdout: stdout.stream,
    stderr: stderr.stream,
    now: () => NOW,
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

function captured(): { stream: Writable; text: () => string } {
  let contents = "";
  return {
    stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }),
    text: () => contents,
  };
}

async function configFile(overrides: Record<string, unknown> = {}): Promise<string> {
  const directory = await temporaryDirectory("aidd-budget-config-");
  const path = join(directory, "config.json");
  await writeFile(path, `${JSON.stringify({
    repositories: ["owner/repo"],
    github_app: { app_id: 1, private_key_path: testGitHubAppKeyPath(), installations: { owner: 1 } },
    runner_model_token: "model-token",
    runner_model_auth_mode: "oauth",
    runner_image: `sha256:${"a".repeat(64)}`,
    repository_workspaces: { "owner/repo": "/work/repo" },
    repository_model_data_policies: { "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" } },
    data_directory: "/private/controller",
    proxy_image: `proxy@sha256:${"b".repeat(64)}`,
    container_runtime: process.execPath,
    ...overrides,
  })}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}
