import { execFile } from "node:child_process";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Controller, FileRunStore, type IssueContext, type IssueSource, type PullRequestInput, type RunArtifacts, type RunRecord, type TaskRef } from "@aidd-autopilot/core";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { testGitHubApp, testGitHubAppKeyPath } from "../../../fixtures/github-app.js";
import { assertHostCapacity, loadConfig, type ControllerConfig } from "../src/config.js";
import { runCli } from "../src/main.js";
import { runLockPath, spawnDetachedWorker, withRunLock } from "../src/run-worker.js";

// Concurrency at the controller boundary: the tick lock serializes dispatch decisions, the run lock
// gives each run one worker, and the host capacity gate refuses settings that do not fit.

const temporaryDirectories: string[] = [];
const imagesPinned = async () => undefined;
const hostFits = async () => ({ cpus: 64, memoryBytes: 1024 ** 4 });

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("max_concurrent_runs configuration", () => {
  it("defaults to one run and accepts a positive integer", async () => {
    await expect(loadConfig(await configFile())).resolves.toMatchObject({ maxConcurrentRuns: 1 });
    await expect(loadConfig(await configFile({ max_concurrent_runs: 3 }))).resolves.toMatchObject({ maxConcurrentRuns: 3 });
  });

  it.each([0, -1, 1.5, "2"])("rejects %s", async (value) => {
    await expect(loadConfig(await configFile({ max_concurrent_runs: value }))).rejects.toThrow("max_concurrent_runs");
  });
});

describe("host capacity gate", () => {
  const GIB = 1024 ** 3;

  it("accepts runs that fit in Docker's CPUs and memory, and refuses one run more, naming the keys", () => {
    // One run at 2 CPUs / 4 GiB needs 3.2 CPUs and 4.375 GiB with its proxy and holders.
    const config = { ...baseConfig("/data"), containerCpus: 2, containerMemory: "4g", maxConcurrentRuns: 2 };

    expect(() => assertHostCapacity(config, { cpus: 7, memoryBytes: 9 * GIB })).not.toThrow();
    expect(() => assertHostCapacity({ ...config, maxConcurrentRuns: 3 }, { cpus: 7, memoryBytes: 64 * GIB }))
      .toThrow(/max_concurrent_runs \(3\).*9\.6 CPUs.*Docker has 7 CPUs/);
    expect(() => assertHostCapacity(config, { cpus: 64, memoryBytes: 8 * GIB })).toThrow("container_memory");
  });

  it("never refuses a single run, so a host that ran one run before still does", () => {
    const config = { ...baseConfig("/data"), containerCpus: 2, containerMemory: "4g", maxConcurrentRuns: 1 };

    expect(() => assertHostCapacity(config, { cpus: 1, memoryBytes: 1024 ** 3 })).not.toThrow();
  });

  it("refuses dispatch at tick, still recovers a started run before the gate, and launches no queued run", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 4, issues: [issue(1)] });
    await writeRecord(f.stateDirectory, { run_id: "run-orphan", state: "running", runner_cleanup_completed: false });
    await writeRecord(f.stateDirectory, { run_id: "run-queued", state: "queued", runner_cleanup_completed: false });

    const result = await f.tick({ hostResources: async () => ({ cpus: 2, memoryBytes: 1024 ** 3 }) });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Dispatch refused: max_concurrent_runs (4)");
    expect(f.started).toEqual(["run-orphan"]);
    expect(f.issues.mutations).toEqual([]);
  });

  it("hands a queued run whose worker never started to a worker once the gates pass", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 1, issues: [issue(2)] });
    await writeRecord(f.stateDirectory, {
      run_id: "run-queued",
      state: "queued",
      runner_cleanup_completed: false,
      request: { task: issue(1) } as NonNullable<RunRecord["request"]>,
    });

    const result = await f.tick();

    expect(result.exitCode).toBe(0);
    // The queued run holds the only slot, so the queued Issue waits.
    expect(f.started).toEqual(["run-queued"]);
    expect(await issuesOfRecords(f.stateDirectory)).toEqual([1]);
  });
});

describe("dispatch through tick", () => {
  it("hands up to max_concurrent_runs new runs to workers in one tick and returns without running them", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 2, issues: [issue(1), issue(2), issue(3)] });

    const result = await f.tick();

    expect(result.exitCode).toBe(0);
    expect(f.started).toHaveLength(2);
    expect(await issuesOfRecords(f.stateDirectory)).toEqual([1, 2]);
    expect((await records(f.stateDirectory)).map((record) => record.state)).toEqual(["queued", "queued"]);
  });

  it("never dispatches the same Issue twice when two ticks race", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 2, issues: [issue(7)], listingDelayMs: 50 });

    const results = await Promise.all([f.tick(), f.tick(), f.tick()]);
    const after = await f.tick();

    expect([...results, after].map((result) => result.exitCode)).toEqual([0, 0, 0, 0]);
    expect(await issuesOfRecords(f.stateDirectory)).toEqual([7]);
    // The later tick adopts the queued run (its worker never started here), but never dispatches it again.
    expect(new Set(f.started).size).toBe(1);
  });

  it("does not adopt or re-dispatch a run whose worker holds its run lock", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 2, issues: [issue(7)] });
    await f.tick();
    const [runId] = f.started;
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const worker = withRunLock(runLockPath(f.stateDirectory, runId!), async () => { locked?.(); await blocked; });
    await acquired;

    try {
      await f.tick();
      expect(f.started).toEqual([runId]);
      expect(await issuesOfRecords(f.stateDirectory)).toEqual([7]);
    } finally {
      unblock?.();
      await worker;
    }
  });
});

describe("controller run-worker", () => {
  it("advances the run under its run lock", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 1, issues: [] });
    const advanced: string[] = [];
    let lockHeld = false;

    const exitCode = await runCli(["run-worker", "run-1"], {
      load: async () => f.config,
      compose: () => ({
        controller: {
          advance: async (runId: string) => {
            advanced.push(runId);
            lockHeld = !(await withRunLock(runLockPath(f.stateDirectory, runId), async () => undefined)).acquired;
          },
        } as never,
        repositoryConfigs: fixedRepositoryConfigs(f.config.repositories),
        pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
        stateDirectory: f.stateDirectory,
      }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });

    expect({ exitCode, advanced, lockHeld }).toEqual({ exitCode: 0, advanced: ["run-1"], lockHeld: true });
  });

  it("does nothing when another worker owns the run", async () => {
    const f = await tickFixture({ maxConcurrentRuns: 1, issues: [] });
    const advanced: string[] = [];
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const worker = withRunLock(runLockPath(f.stateDirectory, "run-1"), async () => { locked?.(); await blocked; });
    await acquired;

    try {
      const exitCode = await runCli(["run-worker", "run-1"], {
        load: async () => f.config,
        compose: () => ({
          controller: { advance: async (runId: string) => { advanced.push(runId); } } as never,
          repositoryConfigs: fixedRepositoryConfigs(f.config.repositories),
          pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
          stateDirectory: f.stateDirectory,
        }),
        stdout: captureStream().stream,
        stderr: captureStream().stream,
      });
      expect({ exitCode, advanced }).toEqual({ exitCode: 0, advanced: [] });
    } finally {
      unblock?.();
      await worker;
    }
  });

  it.each([[[]], [["../escape"]], [["run-1", "extra"]]])("rejects the arguments %j", async (arguments_) => {
    const stderr = captureStream();
    expect(await runCli(["run-worker", ...arguments_], { stderr: stderr.stream })).toBe(2);
    expect(stderr.text()).toContain("run-worker <run_id>");
  });
});

describe("detached worker start", () => {
  it("returns the worker's handshake and leaves the worker running on its own", async () => {
    const directory = await temporaryDirectory("aidd-worker-spawn-");
    const marker = join(directory, "finished");
    const script = `process.send("ready", undefined, undefined, () => { process.disconnect(); setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "done"), 100); });`;

    await expect(spawnDetachedWorker({ argv: [process.execPath, "-e", script], logPath: join(directory, "logs", "run.log"), environment: process.env }))
      .resolves.toBe("ready");
    await until(async () => (await readdir(directory)).includes("finished"));
  });

  it("reports busy when another worker owns the run", async () => {
    const directory = await temporaryDirectory("aidd-worker-busy-");
    const script = `process.send("busy", undefined, undefined, () => process.disconnect());`;

    await expect(spawnDetachedWorker({ argv: [process.execPath, "-e", script], logPath: join(directory, "run.log"), environment: process.env }))
      .resolves.toBe("busy");
  });

  it("fails when the worker exits without a handshake, and keeps its output in the log", async () => {
    const directory = await temporaryDirectory("aidd-worker-silent-");
    const logPath = join(directory, "run.log");

    await expect(spawnDetachedWorker({ argv: [process.execPath, "-e", "console.error('cannot load config'); process.exit(1)"], logPath, environment: process.env }))
      .rejects.toThrow("worker exited before it reported");
    expect(await readFile(logPath, "utf8")).toContain("cannot load config");
  });

  it("kills a worker that stays silent past the timeout", async () => {
    const directory = await temporaryDirectory("aidd-worker-timeout-");

    await expect(spawnDetachedWorker({ argv: [process.execPath, "-e", "setInterval(() => undefined, 1000)"], logPath: join(directory, "run.log"), environment: process.env, timeoutMs: 200 }))
      .rejects.toThrow("worker did not report within 200 ms");
  });
});

function issue(issueNumber: number): TaskRef {
  return { provider: "github", repository: "owner/repo", issue_number: issueNumber };
}

/** Lists its Issues until they are marked running, like the aidd:run label listing. */
class QueueIssueSource implements IssueSource {
  readonly mutations: string[] = [];
  constructor(private queued: TaskRef[], private readonly listingDelayMs = 0) {}
  async listQueued(): Promise<TaskRef[]> {
    if (this.listingDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.listingDelayMs));
    return [...this.queued];
  }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "T", body: "B", comments: [] }; }
  async markRunning(task: TaskRef): Promise<void> {
    this.mutations.push(`running:${task.issue_number}`);
    this.queued = this.queued.filter((entry) => entry.issue_number !== task.issue_number);
  }
  async markQueued(): Promise<void> { this.mutations.push("queued"); }
  async markNeedsInfo(): Promise<void> { this.mutations.push("needs-info"); }
  async markBlocked(): Promise<void> { this.mutations.push("blocked"); }
  async publishPullRequest(_task: TaskRef, _input: PullRequestInput): Promise<string> { return "https://example.test/pr/1"; }
  async markDone(): Promise<void> { this.mutations.push("done"); }
  async markSplitProposed(): Promise<void> { this.mutations.push("split-proposed"); }
}

class NoArtifacts implements RunArtifacts {
  async writeRequest(request: RunRequest): Promise<string> { return join(request.workspace.artifact_dir, "request.json"); }
  async readResult(): Promise<unknown> { return undefined; }
  async writeResult(_result: RunResult): Promise<void> {}
}

/**
 * A production tick (runCli, tick lock, gates) over a real controller and FileRunStore. Workers are not
 * run: `started` records each run handed to one, as the detached start would.
 */
async function tickFixture(input: { maxConcurrentRuns: number; issues: TaskRef[]; listingDelayMs?: number }) {
  const directory = await temporaryDirectory("aidd-concurrent-tick-");
  const config: ControllerConfig = { ...baseConfig(directory), maxConcurrentRuns: input.maxConcurrentRuns };
  await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
  const stateDirectory = join(directory, "production", "runs");
  await mkdir(stateDirectory, { recursive: true });
  const issues = new QueueIssueSource(input.issues, input.listingDelayMs);
  let sequence = 0;
  const controller = new Controller({
    issue: issues,
    runner: {
      launch: async () => { throw new Error("no worker runs in this fixture"); },
      collect: async () => undefined,
      cleanup: async () => undefined,
    },
    store: new FileRunStore(stateDirectory),
    artifacts: new NoArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: config.runnerImage,
    adapterVersions: { issue: "test", runner: "test" },
    limits: config.limits,
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: join(directory, "artifacts", runId) }),
    modelDataPolicy: () => modelDataPolicy(),
    splitMessages: aiddSplitMessages,
    createRunId: () => `run-${++sequence}`,
  });
  const started: string[] = [];
  const tick = async (extra: { hostResources?: () => Promise<{ cpus: number; memoryBytes: number }> } = {}) => {
    const stderr = captureStream();
    const exitCode = await runCli(["tick"], {
      load: async () => config,
      verifyImages: imagesPinned,
      hostResources: extra.hostResources ?? hostFits,
      workers: async (runId) => { started.push(runId); },
      compose: () => ({
        controller,
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
        pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
        stateDirectory,
      }),
      stdout: captureStream().stream,
      stderr: stderr.stream,
      now: () => new Date("2026-11-30T00:00:00Z"),
    });
    return { exitCode, stderr: stderr.text() };
  };
  return { config, stateDirectory, issues, started, tick };
}

async function records(stateDirectory: string): Promise<RunRecord[]> {
  const names = (await readdir(stateDirectory)).filter((name) => name.endsWith(".json")).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(stateDirectory, name), "utf8")) as RunRecord));
}

async function issuesOfRecords(stateDirectory: string): Promise<number[]> {
  return (await records(stateDirectory)).map((record) => record.request!.task.issue_number).sort((first, second) => first - second);
}

async function writeRecord(stateDirectory: string, record: Partial<RunRecord> & { run_id: string }): Promise<void> {
  await writeFile(join(stateDirectory, `${record.run_id}.json`), JSON.stringify({ state_changed_at: "2026-11-29T00:00:00.000Z", ...record }));
}

function modelDataPolicy() {
  return { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };
}

function baseConfig(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    repositoryModelDataPolicies: { "owner/repo": modelDataPolicy() },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: `proxy@sha256:${"b".repeat(64)}`,
    containerRuntime: process.execPath,
    containerRuntimeArgv0: "node",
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
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
  };
}

async function configFile(overrides: Record<string, unknown> = {}): Promise<string> {
  const directory = await temporaryDirectory("aidd-concurrent-config-");
  const path = join(directory, "config.json");
  await writeFile(path, `${JSON.stringify({
    repositories: ["owner/repo"],
    github_app: { app_id: 1, private_key_path: testGitHubAppKeyPath(), installations: { owner: 1 } },
    runner_model_token: "model-token",
    runner_model_auth_mode: "oauth",
    runner_image: `sha256:${"a".repeat(64)}`,
    repository_workspaces: { "owner/repo": "/work/repo" },
    repository_model_data_policies: { "owner/repo": modelDataPolicy() },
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

async function initializeMappedRepository(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", directory]);
  await run("git", ["-C", directory, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolveRun, reject) => {
    execFile(command, arguments_, (error) => error === null ? resolveRun() : reject(error));
  });
}

function captureStream(): { stream: Writable; text: () => string } {
  let contents = "";
  return {
    stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }),
    text: () => contents,
  };
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}
