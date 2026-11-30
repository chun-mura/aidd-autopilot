import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { describe, expect, it } from "vitest";
import { succeededResult } from "../../../fixtures/workflows/fake-runner.js";
import {
  Controller,
  type IssueContext,
  type IssueSource,
  type LaunchedRun,
  type PullRequestInput,
  type RepositoryConfigResolution,
  type RunArtifacts,
  type RunRecord,
  type RunnerLauncher,
  type RunStore,
  type TaskRef,
} from "../src/index.js";

// Dispatch with more than one slot: which runs start, in which order, and that an Issue is never
// dispatched twice. Dispatch only records runs; workers advance them.

const NOW = new Date("2026-11-30T00:00:00.000Z");
const policy = { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };

function issue(repository: string, issueNumber: number): TaskRef {
  return { provider: "github", repository, issue_number: issueNumber };
}

class MemoryRunStore implements RunStore {
  readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return structuredClone(this.records.get(runId)); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
  all(): RunRecord[] { return [...this.records.values()].map((record) => structuredClone(record)); }
}

class MemoryArtifacts implements RunArtifacts {
  async writeRequest(request: RunRequest): Promise<string> { return `/artifacts/${request.run_id}/request.json`; }
  async readResult(runId: string): Promise<unknown> { return succeededResult({ runId, branch: `aidd/${runId}`, pr: { title: "t", body: "b" } }); }
  async writeResult(_result: RunResult): Promise<void> {}
}

/** Lists Issues like GitHub: a state label change moves the Issue out of the aidd:run listing. */
class ListingIssueSource implements IssueSource {
  readonly calls: string[] = [];
  queued: TaskRef[];
  resumable: TaskRef[];
  /** When set, label changes fail, so the listing keeps returning the Issue. */
  failLabels = false;

  constructor(input: { queued?: TaskRef[]; resumable?: TaskRef[] } = {}) {
    this.queued = [...(input.queued ?? [])];
    this.resumable = [...(input.resumable ?? [])];
  }

  async listQueued(): Promise<TaskRef[]> { return [...this.queued]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return [...this.resumable]; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "t", body: "b", comments: [] }; }
  async markQueued(task: TaskRef): Promise<void> {
    this.calls.push(`markQueued:${task.repository}#${task.issue_number}`);
    this.resumable = this.resumable.filter((entry) => !same(entry, task));
    this.queued.push(task);
  }
  async markRunning(task: TaskRef): Promise<void> {
    this.calls.push(`markRunning:${task.repository}#${task.issue_number}`);
    if (this.failLabels) throw new Error("GitHub timeout while labeling");
    this.queued = this.queued.filter((entry) => !same(entry, task));
  }
  async markNeedsInfo(): Promise<void> {}
  async markBlocked(task: TaskRef): Promise<void> {
    this.calls.push(`markBlocked:${task.repository}#${task.issue_number}`);
    this.queued = this.queued.filter((entry) => !same(entry, task));
  }
  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> { return `https://example.test/pull/${input.idempotency_key}`; }
  async markDone(task: TaskRef): Promise<void> { this.calls.push(`markDone:${task.repository}#${task.issue_number}`); }
  async markSplitProposed(task: TaskRef): Promise<void> { this.calls.push(`markSplitProposed:${task.repository}#${task.issue_number}`); }
}

function same(first: TaskRef, second: TaskRef): boolean {
  return first.repository === second.repository && first.issue_number === second.issue_number;
}

/** A runner whose runs stay in flight until released, so tests can observe runs that overlap. */
class GatedRunner implements RunnerLauncher {
  readonly launched: string[] = [];
  private readonly gates = new Map<string, { promise: Promise<void>; release: () => void }>();
  async launch(requestPath: string): Promise<LaunchedRun> {
    const runId = /\/([^/]+)\/request[.]json$/.exec(requestPath)![1]!;
    this.launched.push(runId);
    return { run_id: runId };
  }
  async collect(run: LaunchedRun): Promise<unknown> { await this.gate(run.run_id).promise; return undefined; }
  async cleanup(): Promise<void> {}
  release(runId: string): void { this.gate(runId).release(); }
  private gate(runId: string): { promise: Promise<void>; release: () => void } {
    let gate = this.gates.get(runId);
    if (gate === undefined) {
      let release: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      gate = { promise, release };
      this.gates.set(runId, gate);
    }
    return gate;
  }
}

function system(options: {
  issue: ListingIssueSource;
  repositoryConfig?: (repository: string) => RepositoryConfigResolution;
  emergencyStop?: () => Promise<string | undefined>;
}) {
  const store = new MemoryRunStore();
  const runner = new GatedRunner();
  let sequence = 0;
  const controller = new Controller({
    issue: options.issue,
    runner,
    store,
    artifacts: new MemoryArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:runner",
    adapterVersions: { issue: "fake", runner: "fake" },
    limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 },
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: `/artifacts/${runId}` }),
    modelDataPolicy: () => policy,
    splitMessages: { pullRequest: () => ({ title: "t", body: "b" }), comment: () => "c" },
    createRunId: () => `run-${++sequence}`,
    now: () => NOW,
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
    ...(options.emergencyStop === undefined ? {} : { emergencyStop: options.emergencyStop }),
  });
  return { controller, store, runner };
}

function record(runId: string, state: RunRecord["state"], task: TaskRef, extra: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: runId,
    state,
    state_changed_at: "2026-11-29T00:00:00.000Z",
    attempt: 1,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:runner",
    adapter_versions: {},
    runner_cleanup_completed: true,
    request: {
      schema_version: 1,
      run_id: runId,
      task,
      issue_context: { title: "t", body: "b", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 3 },
      workspace: { branch: `aidd/${runId}`, artifact_dir: `/artifacts/${runId}` },
    },
    ...extra,
  };
}

function tasksOf(store: MemoryRunStore, runIds: string[]): string[] {
  return runIds.map((runId) => {
    const task = store.records.get(runId)?.request?.task;
    return task === undefined ? runId : `${task.repository}#${task.issue_number}`;
  });
}

describe("Controller.dispatch", () => {
  it("records up to max_concurrent_runs Issues as queued and starts nothing", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 1), issue("o/a", 2), issue("o/a", 3)] });
    const { controller, store, runner } = system({ issue: issues });

    const dispatched = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 2 });

    expect(tasksOf(store, dispatched)).toEqual(["o/a#1", "o/a#2"]);
    expect(store.all().map((entry) => entry.state)).toEqual(["queued", "queued"]);
    expect(runner.launched).toEqual([]);
    expect(issues.calls).toEqual([]);
  });

  it("counts queued, starting, running, collecting, and worker-owned runs against the bound", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 10), issue("o/a", 11)] });
    const { controller } = system({ issue: issues });
    const records = [
      record("r-run", "running", issue("o/a", 1)),
      record("r-retry", "retry_wait", issue("o/a", 2), { next_attempt_at: "2026-12-01T00:00:00.000Z" }),
      record("r-done", "succeeded", issue("o/a", 3)),
    ];

    expect(await controller.dispatch({ records, owned: new Set(["r-retry"]), maxConcurrentRuns: 3 })).toHaveLength(1);
    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })).toEqual([]);
  });

  it("keeps each repository within its own bound and fills the rest from other repositories", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/busy", 1), issue("o/busy", 2), issue("o/idle", 3)] });
    const { controller, store } = system({
      issue: issues,
      repositoryConfig: (repository) => ({
        ok: true,
        base_branch: "main",
        limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 },
        blob_sha: null,
        ...(repository === "o/busy" ? { max_concurrent_runs: 1 } : {}),
      }),
    });

    const dispatched = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 3 });

    expect(tasksOf(store, dispatched)).toEqual(["o/busy#1", "o/idle#3"]);
  });

  it("counts a repository's in-flight runs against its own bound", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/busy", 2)] });
    const { controller } = system({
      issue: issues,
      repositoryConfig: () => ({ ok: true, base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 }, blob_sha: null, max_concurrent_runs: 1 }),
    });

    expect(await controller.dispatch({ records: [record("r-1", "running", issue("o/busy", 1))], owned: new Set(), maxConcurrentRuns: 3 })).toEqual([]);
  });

  it("starts due retries first, then answered needs-info Issues, then queued Issues in listing order", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 30), issue("o/a", 31)], resumable: [issue("o/a", 20)] });
    const { controller, store } = system({ issue: issues });
    const records = [
      record("r-later", "retry_wait", issue("o/a", 11), { next_attempt_at: "2026-11-29T12:00:00.000Z" }),
      record("r-early", "retry_wait", issue("o/a", 10), { next_attempt_at: "2026-11-29T06:00:00.000Z" }),
      record("r-future", "retry_wait", issue("o/a", 12), { next_attempt_at: "2026-12-01T00:00:00.000Z" }),
    ];

    const dispatched = await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 4 });

    expect(dispatched.slice(0, 2)).toEqual(["r-early", "r-later"]);
    expect(tasksOf(store, dispatched.slice(2))).toEqual(["o/a#20", "o/a#30"]);
    // A retry is relaunched by its worker; dispatch leaves its record as it is.
    expect(store.records.has("r-early")).toBe(false);
    expect(issues.calls).toEqual(["markQueued:o/a#20"]);
  });

  it("does not hand out a retry_wait run that a live worker already owns", async () => {
    const issues = new ListingIssueSource();
    const { controller } = system({ issue: issues });
    const records = [record("r-retry", "retry_wait", issue("o/a", 1), { next_attempt_at: "2026-11-29T00:00:00.000Z" })];

    expect(await controller.dispatch({ records, owned: new Set(["r-retry"]), maxConcurrentRuns: 2 })).toEqual([]);
  });

  it("never dispatches an Issue twice, even when its label change failed and the listing still returns it", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 7)] });
    issues.failLabels = true;
    const { controller, store } = system({ issue: issues });

    const first = await controller.dispatch({ records: store.all(), owned: new Set(), maxConcurrentRuns: 2 });
    await expect(controller.advance(first[0]!)).rejects.toThrow("GitHub timeout while labeling");
    const second = await controller.dispatch({ records: store.all(), owned: new Set(), maxConcurrentRuns: 2 });
    const third = await controller.dispatch({ records: store.all(), owned: new Set(), maxConcurrentRuns: 2 });

    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(third).toEqual([]);
    expect([...store.records.values()].filter((entry) => entry.request?.task.issue_number === 7)).toHaveLength(1);
  });

  it("does not dispatch the same listed Issue twice within one call", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 7), issue("o/a", 7)] });
    const { controller } = system({ issue: issues });

    expect(await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 2 })).toHaveLength(1);
  });

  it("dispatches an Issue again once its earlier run is terminal", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 7)] });
    const { controller } = system({ issue: issues });

    expect(await controller.dispatch({ records: [record("r-old", "blocked", issue("o/a", 7))], owned: new Set(), maxConcurrentRuns: 1 })).toHaveLength(1);
  });

  it("does not use a slot for an Issue it blocks for an invalid repository config", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/bad", 1), issue("o/good", 2)] });
    const { controller, store } = system({
      issue: issues,
      repositoryConfig: (repository) => repository === "o/bad"
        ? { ok: false, errors: ["bad"], blob_sha: null }
        : { ok: true, base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 }, blob_sha: null },
    });

    const dispatched = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 });

    expect(tasksOf(store, dispatched)).toEqual(["o/good#2"]);
    expect(issues.calls).toEqual(["markBlocked:o/bad#1"]);
  });
});

describe("Controller.advance", () => {
  it("launches a queued run, marks the Issue running, and finishes it", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 1)] });
    const { controller, store, runner } = system({ issue: issues });
    const [runId] = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 });

    const advancing = controller.advance(runId!);
    await until(() => runner.launched.length === 1);
    expect(store.records.get(runId!)?.state).toBe("collecting");
    runner.release(runId!);
    await advancing;

    expect(issues.calls).toEqual(["markRunning:o/a#1", "markDone:o/a#1"]);
    expect(store.records.get(runId!)?.state).toBe("succeeded");
  });

  it("runs two dispatched runs at the same time", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 1), issue("o/b", 2)] });
    const { controller, store, runner } = system({ issue: issues });
    const dispatched = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 2 });

    const workers = dispatched.map((runId) => controller.advance(runId));
    await until(() => runner.launched.length === 2);
    expect(dispatched.map((runId) => store.records.get(runId)?.state)).toEqual(["collecting", "collecting"]);
    for (const runId of dispatched) runner.release(runId);
    await Promise.all(workers);

    expect(dispatched.map((runId) => store.records.get(runId)?.state)).toEqual(["succeeded", "succeeded"]);
  });

  it("blocks a queued run without launching it when an emergency stop arrived after dispatch", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 1)] });
    let stop: string | undefined;
    const { controller, store, runner } = system({ issue: issues, emergencyStop: async () => stop });
    const [runId] = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 });
    stop = "Emergency stop: drill";

    await controller.advance(runId!);

    expect(runner.launched).toEqual([]);
    expect(store.records.get(runId!)).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
    expect(issues.calls).toEqual(["markBlocked:o/a#1"]);
  });

  it("exits quietly for a run that is already finished, without counting a failure", async () => {
    const issues = new ListingIssueSource();
    const { controller, store, runner } = system({ issue: issues });
    await store.save(record("r-1", "blocked", issue("o/a", 1)));

    await controller.advance("r-1");

    expect(runner.launched).toEqual([]);
    expect(store.records.get("r-1")).not.toHaveProperty("transient_failures");
    expect(issues.calls).toEqual([]);
  });

  it("blocks a run left in starting by a worker that died, without launching it again", async () => {
    const issues = new ListingIssueSource();
    const { controller, store, runner } = system({ issue: issues });
    await store.save(record("r-1", "starting", issue("o/a", 1), { runner_cleanup_completed: false }));

    await controller.advance("r-1");

    expect(runner.launched).toEqual([]);
    expect(store.records.get("r-1")?.state).toBe("blocked");
  });

  it("counts each unfinished automation fire as a held slot, in its repository too", async () => {
    const issues = new ListingIssueSource({ queued: [issue("o/a", 1), issue("o/b", 2)] });
    const { controller, store } = system({
      issue: issues,
      repositoryConfig: (repository) => ({
        ok: true, base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 }, blob_sha: null,
        ...(repository === "o/a" ? { max_concurrent_runs: 1 } : {}),
      }),
    });

    const dispatched = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 2, reservedSlots: ["o/a"] });

    expect(tasksOf(store, dispatched)).toEqual(["o/b#2"]);
  });

  it("records an automation Issue's origin, narrows its budget to the automation's, and keeps the origin out of the request", async () => {
    const automationIssue: TaskRef = { ...issue("o/a", 5), origin: { kind: "automation", automation_id: "weekly", fire_id: "fire-1" } };
    const { controller, store } = system({
      issue: new ListingIssueSource({ queued: [automationIssue] }),
      repositoryConfig: () => ({
        ok: true, base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 }, blob_sha: null,
        automations: [{ id: "weekly", trigger: { kind: "schedule", cron: "0 1 * * 1" }, issue: { title_template: "t", body_template: "b" }, limits: { max_fires_per_hour: 1, max_concurrent: 1, max_usd: 2 } }],
      }),
    });

    const [runId] = await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 });

    const saved = store.records.get(runId!)!;
    expect(saved.origin).toEqual({ kind: "automation", automation_id: "weekly" });
    expect(saved.task_limits?.max_usd).toBe(2);
    expect(saved.request?.task).toEqual(issue("o/a", 5));
  });
});

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition not reached");
}
