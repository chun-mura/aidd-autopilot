import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  AutomationScheduler,
  Controller,
  FileRunStore,
  isFireId,
  type AutomationIssueSink,
  type AutomationPreflight,
  type IssueContext,
  type IssueSource,
  type LaunchedRun,
  type NotificationEvent,
  type PendingAutomationIssue,
  type PreflightOutcome,
  type PullRequestInput,
  type RepositoryConfigResolution,
  type ResolvedAutomation,
  type RunArtifacts,
  type RunRecord,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import { succeededResult } from "../../fixtures/workflows/fake-runner.js";
import { testGitHubApp } from "../../fixtures/github-app.js";
import { FileAutomationStateStore, FileFireStore } from "../../apps/controller/src/automation-store.js";
import type { ControllerConfig } from "../../apps/controller/src/config.js";
import { activeEmergencyStopMessage } from "../../apps/controller/src/emergency-stop.js";
import { runCli } from "../../apps/controller/src/main.js";
import { runLockPath, withRunLock } from "../../apps/controller/src/run-worker.js";

// Automations end to end through the production tick: a schedule fires within its limits, the controller
// opens an Issue, and that Issue reaches a pull request through the existing route. A preflight that fails
// opens nothing; a fire over the limit is discarded and recorded; an emergency stop fires nothing.

const temporaryDirectories: string[] = [];
const temporaryRoot = fileURLToPath(new URL("../../node_modules/.cache/aidd-e2e-tests/", import.meta.url));

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const hourly: ResolvedAutomation = {
  id: "hourly",
  trigger: { kind: "schedule", cron: "0 * * * *" },
  issue: { title_template: "cleanup {{trigger.slot}}", body_template: "Tidy the repository." },
  limits: { max_fires_per_hour: 1, max_concurrent: 1, max_usd: 2 },
};

describe("automations through the tick", () => {
  it("fires a schedule within its limits, opens an Issue, and the Issue reaches a pull request through the existing route", async () => {
    const f = await fixture({ automation: hourly });
    expect(await f.tick("2026-11-30T10:00:00Z")).toBe(0);
    expect(f.github.created).toEqual([]);

    expect(await f.tick("2026-11-30T11:00:30Z")).toBe(0);
    await f.workersDone();
    expect(f.github.created).toEqual([expect.objectContaining({ title: "cleanup 2026-11-30T11:00:00.000Z", automation_id: "hourly" })]);
    expect(f.github.created[0]!.body).toContain("Tidy the repository.");

    // The next tick dispatches the automation Issue like any queued Issue.
    expect(await f.tick("2026-11-30T11:01:00Z")).toBe(0);
    await f.workersDone();
    const [run] = await f.runs();
    expect(run).toMatchObject({ state: "succeeded", origin: { kind: "automation", automation_id: "hourly" }, task_limits: { max_usd: 2 } });
    expect(run!.request?.task).toEqual({ provider: "github", repository: "owner/repo", issue_number: 501, display_name: "cleanup 2026-11-30T11:00:00.000Z" });
    expect(f.github.pullRequests).toHaveLength(1);
    expect(f.github.calls).toContain("done:501");
  });

  it("opens no Issue when the preflight exits non-zero, and records why", async () => {
    const f = await fixture({ automation: { ...hourly, preflight: { commands: ["sh is-needed.sh"], timeout_seconds: 60 } } });
    f.preflight.outcome = { exit_code: 1, timed_out: false, output_tail: "nothing to do" };
    await f.tick("2026-11-30T10:00:00Z");
    await f.tick("2026-11-30T11:00:30Z");
    await f.workersDone();

    expect(f.preflight.calls).toEqual(["prepare", "run:sh is-needed.sh", "cleanup"]);
    expect(f.github.created).toEqual([]);
    const fires = await f.fires.list();
    expect(fires.map((fire) => fire.state)).toEqual(["skipped"]);
    expect(await f.states.load("owner/repo", "hourly")).toMatchObject({ discarded: [{ reason: "preflight_failed", detail: "preflight exited 1: nothing to do" }] });
    expect(f.events).toEqual([expect.objectContaining({ type: "automation_discarded", reason: "preflight_failed" })]);
  });

  it("discards a fire over the per-hour limit and keeps the record", async () => {
    const f = await fixture({ automation: { ...hourly, trigger: { kind: "schedule", cron: "*/20 * * * *" }, limits: { max_fires_per_hour: 1, max_concurrent: 2 } } });
    await f.tick("2026-11-30T10:00:00Z");
    await f.tick("2026-11-30T10:20:00Z");
    await f.workersDone();
    expect(f.github.created).toHaveLength(1);
    // The Issue is still open; the run's slot is in use, so give it room by finishing the run first.
    await f.tick("2026-11-30T10:21:00Z");
    await f.workersDone();

    await f.tick("2026-11-30T10:40:00Z");
    await f.workersDone();

    expect(f.github.created).toHaveLength(1);
    expect(await f.states.load("owner/repo", "hourly")).toMatchObject({
      last_slot: "2026-11-30T10:40:00.000Z",
      discarded: [{ reason: "rate_limited", trigger_key: "schedule:2026-11-30T10:40:00.000Z" }],
    });
  });

  it("fires nothing while an emergency stop is in force, and at most once after resume", async () => {
    const f = await fixture({ automation: { ...hourly, trigger: { kind: "schedule", cron: "*/10 * * * *" }, limits: { max_fires_per_hour: 6, max_concurrent: 1 } } });
    await f.tick("2026-11-30T10:00:00Z");
    expect((await f.stop("drill")).exitCode).toBe(0);

    expect(await f.tick("2026-11-30T10:35:00Z")).toBe(1);
    expect(await f.fires.list()).toEqual([]);
    expect((await f.states.load("owner/repo", "hourly"))?.last_slot).toBe("2026-11-30T10:00:00.000Z");

    expect(await f.resume()).toBe(0);
    await f.tick("2026-11-30T10:36:00Z");
    await f.workersDone();
    expect(f.github.created).toHaveLength(1);
    expect((await f.fires.list()).map((fire) => fire.trigger_key)).toEqual(["schedule:2026-11-30T10:30:00.000Z"]);
  });

  it("stop ends an unfinished fire without opening its Issue, removing its containers first", async () => {
    const f = await fixture({ automation: hourly });
    await f.fires.save({
      fire_id: "fire-9", repository: "owner/repo", automation_id: "hourly", state: "queued",
      created_at: "2026-11-30T11:00:00.000Z", state_changed_at: "2026-11-30T11:00:00.000Z",
      trigger_key: "schedule:2026-11-30T11:00:00.000Z", trigger: { kind: "schedule", automation_id: "hourly", slot: "2026-11-30T11:00:00.000Z" },
      base_branch: "main", issue: { title: "t", body: "b" },
    });

    const stopped = await f.stop("drill");

    expect(stopped.exitCode).toBe(0);
    expect(stopped.output).toMatchObject({ pending_runs: [] });
    expect(await f.fires.load("fire-9")).toMatchObject({ state: "stopped", outcome: "Emergency stop: drill" });
    expect(f.preflight.calls).toEqual(["cleanup"]);
    expect(f.github.created).toEqual([]);
    expect(await f.resume()).toBe(0);
  });

  it("dry-run prints what would fire and writes nothing", async () => {
    const f = await fixture({ automation: hourly });
    await f.tick("2026-11-30T10:00:00Z");
    const before = await f.states.load("owner/repo", "hourly");

    const output = await f.dryRun("2026-11-30T11:00:30Z");

    expect(output.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as unknown)[0])
      .toEqual({ automations: [{ repository: "owner/repo", automation_id: "hourly", outcome: "fired", trigger_key: "schedule:2026-11-30T11:00:00.000Z" }] });
    expect(await f.states.load("owner/repo", "hourly")).toEqual(before);
    expect(await f.fires.list()).toEqual([]);
    expect(f.github.created).toEqual([]);
  });
});

/** GitHub as the tick sees it: queued Issues, and the automation Issues the controller opens become queued Issues. */
class FakeGitHub implements IssueSource, AutomationIssueSink {
  readonly calls: string[] = [];
  readonly pullRequests: PullRequestInput[] = [];
  readonly created: Array<{ automation_id: string; fire_id: string; title: string; body: string }> = [];
  private queued: TaskRef[] = [];
  private readonly pending = new Map<number, PendingAutomationIssue>();
  async listQueued(): Promise<TaskRef[]> { return [...this.queued]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(task: TaskRef): Promise<IssueContext> {
    const created = this.created[task.issue_number - 501];
    return { title: created?.title ?? "T", body: created?.body ?? "B", comments: [] };
  }
  async markQueued(): Promise<void> {}
  async markRunning(task: TaskRef): Promise<void> {
    this.calls.push(`running:${task.issue_number}`);
    this.queued = this.queued.filter((entry) => entry.issue_number !== task.issue_number);
  }
  async markNeedsInfo(): Promise<void> {}
  async markBlocked(task: TaskRef): Promise<void> { this.calls.push(`blocked:${task.issue_number}`); }
  async publishPullRequest(task: TaskRef, input: PullRequestInput): Promise<string> {
    this.pullRequests.push(input);
    return `https://example.test/pull/${task.issue_number}`;
  }
  async markDone(task: TaskRef): Promise<void> {
    this.calls.push(`done:${task.issue_number}`);
    this.pending.delete(task.issue_number);
  }
  async markSplitProposed(): Promise<void> {}
  async listPendingAutomationIssues(): Promise<PendingAutomationIssue[]> { return [...this.pending.values()]; }
  async createAutomationIssue(input: { automation_id: string; fire_id: string; title: string; body: string }): Promise<number> {
    this.created.push({ automation_id: input.automation_id, fire_id: input.fire_id, title: input.title, body: input.body });
    const number = 500 + this.created.length;
    this.queued.push({ provider: "github", repository: "owner/repo", issue_number: number, display_name: input.title, origin: { kind: "automation", automation_id: input.automation_id, fire_id: input.fire_id } });
    this.pending.set(number, { issue_number: number, automation_id: input.automation_id, fire_id: input.fire_id });
    return number;
  }
}

class FakePreflight implements AutomationPreflight {
  readonly calls: string[] = [];
  outcome: PreflightOutcome = { exit_code: 0, timed_out: false, output_tail: "" };
  async prepare(): Promise<void> { this.calls.push("prepare"); }
  async run(input: { commands: string[] }): Promise<PreflightOutcome> {
    this.calls.push(`run:${input.commands.join(" && ")}`);
    return this.outcome;
  }
  async cleanup(): Promise<void> { this.calls.push("cleanup"); }
}

class ImmediateRunner implements RunnerLauncher {
  async launch(requestPath: string): Promise<LaunchedRun> {
    const request = JSON.parse(await readFile(requestPath, "utf8")) as RunRequest;
    return { run_id: request.run_id };
  }
  async collect(): Promise<unknown> { return undefined; }
  async cleanup(): Promise<void> {}
}

class RequestArtifacts implements RunArtifacts {
  async writeRequest(request: RunRequest): Promise<string> {
    await mkdir(request.workspace.artifact_dir, { recursive: true });
    const path = join(request.workspace.artifact_dir, "request.json");
    await writeFile(path, JSON.stringify(request));
    return path;
  }
  async readResult(runId: string): Promise<unknown> {
    return succeededResult({ runId, branch: `aidd/${runId}`, pr: { title: "t", body: "b" } });
  }
  async writeResult(_result: RunResult): Promise<void> {}
}

async function fixture(options: { automation: ResolvedAutomation }) {
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const directory = await realpath(await mkdtemp(join(temporaryRoot, "aidd-e2e-automation-")));
  temporaryDirectories.push(directory);
  const config = controllerConfig(directory);
  await mkdir(config.repositoryWorkspaces["owner/repo"]!, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", config.repositoryWorkspaces["owner/repo"]!]);
  await run("git", ["-C", config.repositoryWorkspaces["owner/repo"]!, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
  const stateDirectory = join(directory, "production", "runs");
  let clock = new Date("2026-11-30T00:00:00Z");
  const now = () => clock;
  const github = new FakeGitHub();
  const preflight = new FakePreflight();
  const events: NotificationEvent[] = [];
  const resolution: RepositoryConfigResolution = {
    ok: true,
    base_branch: "main",
    limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 1 },
    blob_sha: null,
    automations: [options.automation],
  };
  const repositoryConfigs = { load: async () => new Map([["owner/repo", resolution]]) };
  let sequence = 0;
  const controller = new Controller({
    emergencyStop: () => activeEmergencyStopMessage(directory),
    issue: github,
    runner: new ImmediateRunner(),
    store: new FileRunStore(stateDirectory),
    artifacts: new RequestArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: config.runnerImage,
    adapterVersions: { issue: "e2e", runner: "e2e" },
    limits: config.limits,
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: join(directory, "artifacts", runId) }),
    modelDataPolicy: () => config.repositoryModelDataPolicies["owner/repo"],
    splitMessages: aiddSplitMessages,
    repositoryConfig: () => resolution,
    budgets: config.budgets!,
    createRunId: () => `run-${++sequence}`,
    now,
  });
  const fires = new FileFireStore(join(directory, "production", "automation-fires"));
  const states = new FileAutomationStateStore(join(directory, "production", "automations"));
  let fireSequence = 0;
  const scheduler = new AutomationScheduler({
    states,
    fires,
    issues: github,
    workflowRuns: { listCompletedRuns: async () => [], listFailedJobNames: async () => [] },
    preflight,
    repositories: config.repositories,
    repositoryConfig: () => resolution,
    automationCapConfigured: true,
    catchUpWindowMinutes: 60,
    emergencyStop: () => activeEmergencyStopMessage(directory),
    notifier: { notify: async (event) => { events.push(event); } },
    createFireId: () => `fire-${++fireSequence}`,
    now,
  });
  const automation = { scheduler, fires, states };
  const system = (_config: ControllerConfig, shadowMode: boolean) => ({
    controller,
    repositoryConfigs,
    pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
    stateDirectory: shadowMode ? join(directory, "shadow", "runs") : stateDirectory,
    automation,
    ...(shadowMode ? { shadow: { predictedTerminalResult: () => ({ state: undefined }) } } : {}),
  }) as unknown as ReturnType<NonNullable<Parameters<typeof runCli>[1]>["compose"] & object>;
  // Workers run in this process but outlive the tick, as detached workers do.
  const workers: Array<Promise<unknown>> = [];
  const startWorker = async (id: string): Promise<void> => {
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    workers.push(withRunLock(runLockPath(stateDirectory, id), async () => {
      locked?.();
      if (isFireId(id)) await scheduler.advance(id);
      else await controller.advance(id);
    }).finally(() => locked?.()));
    await acquired;
  };
  const quiet = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  const common = {
    load: async () => config,
    compose: system,
    verifyImages: async () => undefined,
    hostResources: async () => ({ cpus: 64, memoryBytes: 1024 ** 4 }),
    stderr: quiet(),
    lockWaitMs: 10_000,
    lockPollMs: 10,
    countLabeledResources: async () => 0,
  };
  return {
    github, preflight, events, fires, states,
    tick: async (iso: string) => {
      clock = new Date(iso);
      return runCli(["tick"], { ...common, workers: startWorker, stdout: quiet(), now });
    },
    dryRun: async (iso: string) => {
      clock = new Date(iso);
      let text = "";
      const stdout = new Writable({ write(chunk, _encoding, done) { text += String(chunk); done(); } });
      await runCli(["dry-run"], { ...common, workers: async () => { throw new Error("dry-run must not start a worker"); }, stdout, now });
      return text;
    },
    stop: async (reason: string) => {
      let text = "";
      const stdout = new Writable({ write(chunk, _encoding, done) { text += String(chunk); done(); } });
      const exitCode = await runCli(["stop", "--reason", reason], { ...common, stdout, now });
      return { exitCode, output: JSON.parse(text) as Record<string, unknown> };
    },
    resume: () => runCli(["resume"], { ...common, stdout: quiet(), now }),
    workersDone: async () => {
      while (workers.length > 0) await Promise.all(workers.splice(0));
    },
    runs: async (): Promise<RunRecord[]> => {
      const store = new FileRunStore(stateDirectory);
      const records: RunRecord[] = [];
      for (let index = 1; index <= sequence; index += 1) records.push((await store.load(`run-${index}`))!);
      return records;
    },
  };
}

function controllerConfig(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    repositoryModelDataPolicies: { "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" } },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: `proxy@sha256:${"b".repeat(64)}`,
    containerRuntime: "/usr/bin/true",
    containerRuntimeArgv0: "true",
    containerCpus: 2,
    containerMemory: "1g",
    containerPidsLimit: 64,
    workspaceSize: "2g",
    tmpSize: "512m",
    outputSize: "768m",
    maxArtifactBytes: 64 * 1024 * 1024,
    maxBundleBytes: 512 * 1024 * 1024,
    maxArtifactFiles: 2000,
    ingestTimeoutSeconds: 120,
    maxConcurrentRuns: 1,
    budgets: { per_repository: {}, automation: { daily_usd: 20 } },
    limits: { max_usd: 10, max_wall_clock_seconds: 600, max_attempts: 1 },
  };
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolveRun, reject) => {
    execFile(command, arguments_, (error) => error === null ? resolveRun() : reject(error));
  });
}
