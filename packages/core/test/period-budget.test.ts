import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { describe, expect, it } from "vitest";
import {
  Controller,
  RecordBudgetLedger,
  resolveRepositoryConfig,
  summarizeSpending,
  type ControllerEvent,
  type HostBudgets,
  type IssueContext,
  type IssueSource,
  type LaunchedRun,
  type RepositoryConfigResolution,
  type RunArtifacts,
  type RunRecord,
  type RunnerLauncher,
  type RunStore,
  type TaskRef,
} from "../src/index.js";

// Period budgets at dispatch: the daily, monthly, and per-repository caps, counted from RunRecords
// (consumed plus what unfinished runs may still spend), with a fake clock for the UTC period boundary.

const policy = { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };
const LIMITS = { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 };

function issue(repository: string, issueNumber: number): TaskRef {
  return { provider: "github", repository, issue_number: issueNumber };
}

class MemoryRunStore implements RunStore {
  readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return structuredClone(this.records.get(runId)); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
  all(): RunRecord[] { return [...this.records.values()].map((record) => structuredClone(record)); }
}

class NoArtifacts implements RunArtifacts {
  async writeRequest(request: RunRequest): Promise<string> { return `/artifacts/${request.run_id}/request.json`; }
  async readResult(): Promise<unknown> { throw new Error("not used"); }
  async writeResult(_result: RunResult): Promise<void> {}
}

class NoRunner implements RunnerLauncher {
  async launch(): Promise<LaunchedRun> { throw new Error("dispatch must not launch"); }
  async collect(): Promise<unknown> { return undefined; }
  async cleanup(): Promise<void> {}
}

class QueueSource implements IssueSource {
  readonly calls: string[] = [];
  constructor(public queued: TaskRef[], public resumable: TaskRef[] = []) {}
  async listQueued(): Promise<TaskRef[]> { return [...this.queued]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return [...this.resumable]; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(task: TaskRef): Promise<IssueContext> {
    this.calls.push(`fetchContext:${task.repository}#${task.issue_number}`);
    return { title: "t", body: "b", comments: [] };
  }
  async markQueued(task: TaskRef): Promise<void> { this.calls.push(`markQueued:${task.repository}#${task.issue_number}`); }
  async markRunning(): Promise<void> {}
  async markNeedsInfo(): Promise<void> {}
  async markBlocked(task: TaskRef): Promise<void> { this.calls.push(`markBlocked:${task.repository}#${task.issue_number}`); }
  async markSplitProposed(): Promise<void> {}
  async publishPullRequest(): Promise<string> { return "https://example.test/pull/1"; }
  async markDone(): Promise<void> {}
}

function system(options: {
  issue: QueueSource;
  budgets?: HostBudgets;
  clock: { now: Date };
  repositoryConfig?: (repository: string) => RepositoryConfigResolution;
}) {
  const store = new MemoryRunStore();
  const events: ControllerEvent[] = [];
  let sequence = 0;
  const controller = new Controller({
    issue: options.issue,
    runner: new NoRunner(),
    store,
    artifacts: new NoArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:runner",
    adapterVersions: {},
    limits: LIMITS,
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: `/artifacts/${runId}` }),
    modelDataPolicy: () => policy,
    splitMessages: { pullRequest: () => ({ title: "t", body: "b" }), comment: () => "c" },
    createRunId: () => `run-${++sequence}`,
    now: () => options.clock.now,
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
    events: { emit: async (event) => { events.push(event); } },
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
  });
  return { controller, store, events };
}

function record(runId: string, state: RunRecord["state"], task: TaskRef, extra: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: runId,
    state,
    state_changed_at: "2026-11-30T01:00:00.000Z",
    started_at: "2026-11-30T01:00:00.000Z",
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
      limits: LIMITS,
      workspace: { branch: `aidd/${runId}`, artifact_dir: `/artifacts/${runId}` },
    },
    task_limits: LIMITS,
    consumed_usd: 0,
    ...extra,
  };
}

const noRepositoryCaps = { per_repository: {} };

describe("period budgets at dispatch", () => {
  it("stops dispatch when the daily cap is reached and resumes on the next UTC day", async () => {
    const clock = { now: new Date("2026-11-30T23:59:00.000Z") };
    const issues = new QueueSource([issue("o/a", 7)]);
    const { controller, store, events } = system({ issue: issues, budgets: { ...noRepositoryCaps, daily_usd: 10 }, clock });
    const records = [record("spent", "succeeded", issue("o/a", 1), { consumed_usd: 9.8 })];

    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 2 })).toEqual([]);
    // Held, not blocked: the Issue keeps its label and nothing about it was read or changed.
    expect(issues.calls).toEqual([]);
    expect(store.all()).toEqual([]);
    expect(events).toEqual([{
      type: "budget_cap_reached",
      key: "budget_cap_reached:global:daily:2026-11-30",
      occurred_at: "2026-11-30T23:59:00.000Z",
      cap: { scope: "global", period: "daily", period_key: "2026-11-30", cap_usd: 10, spent_usd: 9.8, reserved_usd: 0, remaining_usd: 0.2 },
    }]);

    clock.now = new Date("2026-12-01T00:00:01.000Z");
    const dispatched = await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 2 });
    expect(dispatched).toEqual(["run-1"]);
    expect(store.records.get("run-1")?.task_limits?.max_usd).toBe(5);
  });

  it("lowers the new run's budget to what is left in the period, in the request and the task limits", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const { controller, store } = system({ issue: new QueueSource([issue("o/a", 7)]), budgets: { ...noRepositoryCaps, daily_usd: 10 }, clock });
    const records = [record("spent", "succeeded", issue("o/a", 1), { consumed_usd: 7 })];

    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })).toEqual(["run-1"]);
    const queued = store.records.get("run-1")!;
    expect(queued.task_limits?.max_usd).toBe(3);
    expect(queued.request?.limits.max_usd).toBe(3);
  });

  it("does not dispatch when less than the minimum run budget is left", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const { controller } = system({ issue: new QueueSource([issue("o/a", 7)]), budgets: { ...noRepositoryCaps, daily_usd: 10 }, clock });
    const records = [record("spent", "succeeded", issue("o/a", 1), { consumed_usd: 9.6 })];

    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })).toEqual([]);
  });

  it("counts in-flight reservations so parallel runs never exceed the cap with max_concurrent_runs 2", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const issues = new QueueSource([issue("o/a", 1), issue("o/a", 2), issue("o/a", 3)]);
    const { controller, store } = system({ issue: issues, budgets: { ...noRepositoryCaps, daily_usd: 8 }, clock });

    // One dispatch fills both slots: the second run gets only what the first did not reserve.
    expect(await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 2 })).toEqual(["run-1", "run-2"]);
    const [first, second] = [store.records.get("run-1")!, store.records.get("run-2")!];
    expect(first.task_limits?.max_usd).toBe(5);
    expect(second.task_limits?.max_usd).toBe(3);

    // The first run is still running and has spent 2 of its 5; the second finished at 3. Nothing is left.
    const running = { ...first, state: "running" as const, consumed_usd: 2 };
    const finished = { ...second, state: "succeeded" as const, consumed_usd: 3 };
    issues.queued = [issue("o/a", 3)];
    expect(await controller.dispatch({ records: [running, finished], owned: new Set(), maxConcurrentRuns: 2 })).toEqual([]);

    // Once the running run ends having spent only 2, its unused reservation is released.
    const ended = { ...running, state: "succeeded" as const };
    expect(await controller.dispatch({ records: [ended, finished], owned: new Set(), maxConcurrentRuns: 2 })).toEqual(["run-3"]);
    expect(store.records.get("run-3")?.task_limits?.max_usd).toBe(3);
  });

  it("counts a retry_wait run's remaining task budget and relaunches it without a new check", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const issues = new QueueSource([issue("o/a", 2)]);
    const { controller } = system({ issue: issues, budgets: { ...noRepositoryCaps, daily_usd: 5.2 }, clock });
    const retrying = record("retrying", "retry_wait", issue("o/a", 1), { consumed_usd: 1, next_attempt_at: "2026-11-30T11:00:00.000Z" });

    expect(await controller.dispatch({ records: [retrying], owned: new Set(), maxConcurrentRuns: 2 })).toEqual(["retrying"]);
  });

  it("applies the monthly cap across the UTC month", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const { controller } = system({ issue: new QueueSource([issue("o/a", 9)]), budgets: { ...noRepositoryCaps, monthly_usd: 20 }, clock });
    const records = [
      record("early", "succeeded", issue("o/a", 1), { started_at: "2026-11-01T00:00:00.000Z", consumed_usd: 10 }),
      record("late", "succeeded", issue("o/a", 2), { started_at: "2026-11-29T23:00:00.000Z", consumed_usd: 9.8 }),
      record("october", "succeeded", issue("o/a", 3), { started_at: "2026-10-31T23:59:59.000Z", consumed_usd: 100 }),
    ];

    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })).toEqual([]);
    clock.now = new Date("2026-12-01T00:00:00.000Z");
    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })).toEqual(["run-1"]);
  });

  it("holds only the repository whose own cap is reached", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const issues = new QueueSource([issue("o/capped", 1), issue("o/free", 2)]);
    const { controller, store, events } = system({
      issue: issues,
      budgets: { per_repository: { "o/capped": { daily_usd: 4 } } },
      clock,
      repositoryConfig: (repository) => ({
        ok: true,
        base_branch: "main",
        limits: LIMITS,
        blob_sha: null,
        // The repository narrowed its host cap of 4 to 2.
        ...(repository === "o/capped" ? { budgets: { daily_usd: 2 } } : {}),
      }),
    });
    const records = [record("spent", "succeeded", issue("o/capped", 9), { consumed_usd: 1.8 })];

    const dispatched = await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 2 });
    expect(dispatched.map((runId) => store.records.get(runId)?.request?.task.repository)).toEqual(["o/free"]);
    expect(events.map((event) => event.key)).toEqual(["budget_cap_reached:repository:o/capped:daily:2026-11-30"]);
  });

  it("applies a repository's declared cap when the host sets no budgets at all", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const resolution = resolveRepositoryConfig({
      hostLimits: LIMITS,
      hostMaxConcurrentRuns: 2,
      repository: "o/a",
      snapshot: { default_branch: "main", file: { kind: "present", blob_sha: "b", text: JSON.stringify({ schema_version: 1, budgets: { daily_usd: 1000 } }) } },
    });
    expect(resolution).toMatchObject({ ok: true, budgets: { daily_usd: 1000 } });
    const issues = new QueueSource([issue("o/a", 2)]);
    const { controller, store } = system({ issue: issues, clock, repositoryConfig: () => resolution });
    const records = [record("spent", "succeeded", issue("o/a", 1), { consumed_usd: 999.6 })];

    expect(await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })).toEqual([]);
    expect(issues.calls).toEqual([]);

    // With room left, the run's budget is lowered to the repository's remainder.
    expect(await controller.dispatch({ records: [{ ...records[0]!, consumed_usd: 997 }], owned: new Set(), maxConcurrentRuns: 1 })).toEqual(["run-1"]);
    expect(store.records.get("run-1")?.task_limits?.max_usd).toBe(3);
  });

  it("still blocks an Issue of a repository with an invalid config, whatever the budget", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const issues = new QueueSource([issue("o/a", 1)]);
    const { controller } = system({
      issue: issues,
      budgets: { ...noRepositoryCaps, daily_usd: 0 },
      clock,
      repositoryConfig: () => ({ ok: false, errors: ["bad"], blob_sha: "abc" }),
    });

    expect(await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 })).toEqual([]);
    expect(issues.calls).toEqual(["markBlocked:o/a#1"]);
  });

  it("leaves an answered needs-info Issue untouched when the cap holds it", async () => {
    const clock = { now: new Date("2026-11-30T12:00:00.000Z") };
    const issues = new QueueSource([], [issue("o/a", 1)]);
    const { controller } = system({ issue: issues, budgets: { ...noRepositoryCaps, daily_usd: 0.1 }, clock });

    expect(await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 })).toEqual([]);
    expect(issues.calls).toEqual([]);
  });
});

describe("RecordBudgetLedger", () => {
  it("implements check for any origin and reports why it refused", async () => {
    // Spent 0.5 and may spend 1.5 more: 0.3 of the 2.3 cap is left.
    const ledger = new RecordBudgetLedger({ global: { daily_usd: 2.3 }, repository: () => ({}) }, [
      record("spent", "running", issue("o/a", 1), { consumed_usd: 0.5, task_limits: { ...LIMITS, max_usd: 2 } }),
    ]);
    const now = new Date("2026-11-30T12:00:00.000Z");

    expect(await ledger.check({ repository: "o/a", origin: { kind: "automation", automation_id: "nightly" }, requested_usd: 2, now }))
      .toMatchObject({ allowed: false, reason: "budget_cap reached: daily", reached: [{ remaining_usd: 0.3 }] });
    // A request below the minimum run budget is allowed when all of it fits.
    expect(await ledger.check({ repository: "o/a", origin: { kind: "issue" }, requested_usd: 0.2, now })).toEqual({ allowed: true, max_usd: 0.2 });
  });

  it("reserves nothing for terminal runs, split_proposed included", () => {
    const runs = (["succeeded", "needs_info", "blocked", "failed", "split_proposed"] as const)
      .map((state, index) => record(`t-${index}`, state, issue("o/a", index + 1), { consumed_usd: 1 }));
    const total = summarizeSpending({ records: runs, since: new Date("2026-11-30T00:00:00.000Z"), until: new Date("2026-12-01T00:00:00.000Z"), by: "day" }).total;
    expect(total).toEqual({ key: "total", runs: 5, spent_usd: 5, reserved_usd: 0 });
  });

  it("charges a run to its dispatch day for its whole life", () => {
    const runs = [
      record("yesterday", "succeeded", issue("o/a", 1), { started_at: "2026-11-29T23:00:00.000Z", state_changed_at: "2026-11-30T02:00:00.000Z", consumed_usd: 4 }),
      record("today", "running", issue("o/b", 2), { started_at: "2026-11-30T03:00:00.000Z", consumed_usd: 1 }),
    ];
    const since = new Date("2026-11-01T00:00:00.000Z");
    const until = new Date("2026-12-01T00:00:00.000Z");

    expect(summarizeSpending({ records: runs, since, until, by: "day" })).toEqual({
      rows: [
        { key: "2026-11-29", runs: 1, spent_usd: 4, reserved_usd: 0 },
        { key: "2026-11-30", runs: 1, spent_usd: 1, reserved_usd: 4 },
      ],
      total: { key: "total", runs: 2, spent_usd: 5, reserved_usd: 4 },
    });
    expect(summarizeSpending({ records: runs, since, until, by: "repository" }).rows.map((row) => row.key)).toEqual(["o/a", "o/b"]);
  });
});
