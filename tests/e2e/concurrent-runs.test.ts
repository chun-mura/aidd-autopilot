import { execFile } from "node:child_process";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  Controller,
  FileRunStore,
  type IssueContext,
  type IssueSource,
  type LaunchedRun,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { succeededResult } from "../../fixtures/workflows/fake-runner.js";
import { fixedRepositoryConfigs } from "../../fixtures/repository-configs.js";
import { testGitHubApp } from "../../fixtures/github-app.js";
import type { ControllerConfig } from "../../apps/controller/src/config.js";
import { activeEmergencyStopMessage } from "../../apps/controller/src/emergency-stop.js";
import { runCli } from "../../apps/controller/src/main.js";
import { runLockPath, withRunLock } from "../../apps/controller/src/run-worker.js";

// max_concurrent_runs: 2 end to end through the production tick: one tick dispatches two Issues, returns
// while both runs are in flight in their own workers, and both reach a pull request. An emergency stop
// issued while both are in flight ends both as blocked, through the workers that own them.

const temporaryDirectories: string[] = [];
// The controller data directory must not sit under a group/other-writable ancestor, and Linux /tmp is
// sticky and world-writable, so the fixtures live under the git-ignored node_modules/.cache.
const temporaryRoot = fileURLToPath(new URL("../../node_modules/.cache/aidd-e2e-tests/", import.meta.url));

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("two runs at once (max_concurrent_runs: 2)", () => {
  it("dispatches two Issues in one tick, runs them at the same time, and publishes both", async () => {
    const f = await fixture([issue(1), issue(2)]);

    expect(await f.tick()).toBe(0);
    await until(() => f.runner.inFlight.size === 2);

    // The tick returned with both runs in flight. A second tick finds no free slot and starts nothing.
    expect(await f.tick()).toBe(0);
    expect((await f.records()).map((record) => record.state)).toEqual(["collecting", "collecting"]);
    f.runner.releaseAll();
    await f.workersDone();

    expect((await f.records()).map((record) => record.state)).toEqual(["succeeded", "succeeded"]);
    expect(f.issues.calls.filter((call) => call.startsWith("done:")).sort()).toEqual(["done:1", "done:2"]);
    expect(f.runner.maximumInFlight).toBe(2);
  });

  it("blocks both in-flight runs on an emergency stop and publishes neither", async () => {
    const f = await fixture([issue(1), issue(2)]);
    expect(await f.tick()).toBe(0);
    await until(() => f.runner.inFlight.size === 2);

    const stopped = await f.stop("drill");
    await f.workersDone();

    expect(stopped.exitCode).toBe(0);
    expect(stopped.output).toMatchObject({ pending_runs: [], runs: [{ state: "blocked" }, { state: "blocked" }] });
    expect((await f.records()).map((record) => ({ state: record.state, cleaned: record.runner_cleanup_completed })))
      .toEqual([{ state: "blocked", cleaned: true }, { state: "blocked", cleaned: true }]);
    expect(f.issues.pullRequests).toEqual([]);
    expect(f.issues.calls.filter((call) => call.startsWith("blocked:")).sort()).toEqual(["blocked:1", "blocked:2"]);
  });
});

function issue(issueNumber: number): TaskRef {
  return { provider: "github", repository: "owner/repo", issue_number: issueNumber };
}

class QueueIssueSource implements IssueSource {
  readonly calls: string[] = [];
  readonly pullRequests: PullRequestInput[] = [];
  constructor(private queued: TaskRef[]) {}
  async listQueued(): Promise<TaskRef[]> { return [...this.queued]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "T", body: "B", comments: [] }; }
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
  async markDone(task: TaskRef): Promise<void> { this.calls.push(`done:${task.issue_number}`); }
  async markSplitProposed(task: TaskRef): Promise<void> { this.calls.push(`split:${task.issue_number}`); }
}

/**
 * Holds every run in flight until released. Like the staged runner, a run whose containers an emergency
 * stop removed fails its collect.
 */
class InFlightRunner implements RunnerLauncher {
  readonly inFlight = new Set<string>();
  maximumInFlight = 0;
  private released = false;
  constructor(private readonly dataDirectory: string) {}
  async launch(requestPath: string): Promise<LaunchedRun> {
    const request = JSON.parse(await readFile(requestPath, "utf8")) as RunRequest;
    this.inFlight.add(request.run_id);
    this.maximumInFlight = Math.max(this.maximumInFlight, this.inFlight.size);
    return { run_id: request.run_id };
  }
  async collect(run: LaunchedRun): Promise<unknown> {
    for (;;) {
      if (await activeEmergencyStopMessage(this.dataDirectory) !== undefined) {
        this.inFlight.delete(run.run_id);
        throw new Error(`Runner container vanished during the agent stage: ${run.run_id}`);
      }
      if (this.released) {
        this.inFlight.delete(run.run_id);
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  async cleanup(): Promise<void> {}
  releaseAll(): void { this.released = true; }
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

async function fixture(queued: TaskRef[]) {
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const directory = await realpath(await mkdtemp(join(temporaryRoot, "aidd-e2e-concurrent-")));
  temporaryDirectories.push(directory);
  const config = controllerConfig(directory);
  await mkdir(config.repositoryWorkspaces["owner/repo"]!, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", config.repositoryWorkspaces["owner/repo"]!]);
  await run("git", ["-C", config.repositoryWorkspaces["owner/repo"]!, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
  const stateDirectory = join(directory, "production", "runs");
  const issues = new QueueIssueSource(queued);
  const runner = new InFlightRunner(directory);
  let sequence = 0;
  const controller = new Controller({
    emergencyStop: () => activeEmergencyStopMessage(directory),
    issue: issues,
    runner,
    store: new FileRunStore(stateDirectory),
    artifacts: new RequestArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: config.runnerImage,
    adapterVersions: { issue: "e2e", runner: "e2e" },
    limits: config.limits,
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: join(directory, "artifacts", runId) }),
    modelDataPolicy: () => config.repositoryModelDataPolicies["owner/repo"],
    splitMessages: aiddSplitMessages,
    createRunId: () => `run-${++sequence}`,
  });
  const system = () => ({
    controller,
    repositoryConfigs: fixedRepositoryConfigs(config.repositories),
    pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
    stateDirectory,
  });
  // Each worker runs in this process but outlives the tick, as a detached worker does: the tick only
  // waits until the worker holds its run lock.
  const workers: Array<Promise<unknown>> = [];
  const startWorker = async (runId: string): Promise<void> => {
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    workers.push(withRunLock(runLockPath(stateDirectory, runId), async () => {
      locked?.();
      await controller.advance(runId);
    }).finally(() => locked?.()));
    await acquired;
  };
  const quiet = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  return {
    issues,
    runner,
    tick: () => runCli(["tick"], {
      load: async () => config,
      compose: system,
      verifyImages: async () => undefined,
      hostResources: async () => ({ cpus: 64, memoryBytes: 1024 ** 4 }),
      workers: startWorker,
      stdout: quiet(),
      stderr: quiet(),
      now: () => new Date("2026-11-30T00:00:00Z"),
    }),
    stop: async (reason: string) => {
      let text = "";
      const stdout = new Writable({ write(chunk, _encoding, done) { text += String(chunk); done(); } });
      const exitCode = await runCli(["stop", "--reason", reason], { load: async () => config, compose: system, stdout, stderr: quiet(), lockWaitMs: 10_000, lockPollMs: 10 });
      return { exitCode, output: JSON.parse(text) as Record<string, unknown> };
    },
    workersDone: async () => { await Promise.all(workers); },
    records: async (): Promise<RunRecord[]> => {
      const store = new FileRunStore(stateDirectory);
      return [(await store.load("run-1"))!, (await store.load("run-2"))!];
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
    // An executable that lists no containers, so stop's container removal is a no-op here.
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
    maxConcurrentRuns: 2,
    limits: { max_usd: 10, max_wall_clock_seconds: 600, max_attempts: 1 },
  };
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolveRun, reject) => {
    execFile(command, arguments_, (error) => error === null ? resolveRun() : reject(error));
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}
