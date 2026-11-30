import type { RunRequest } from "@aidd-autopilot/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  FakeRunnerLauncher,
  succeededResult,
} from "../../../fixtures/workflows/fake-runner.js";
import {
  Controller,
  type IssueContext,
  type IssueSource,
  type ModelDataPolicy,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunStore,
  type TaskRef,
} from "../src/index.js";

/** One in-process tick: dispatch at most one run, then run it the way its worker would. */
async function tick(controller: Controller, records: readonly RunRecord[] = []): Promise<void> {
  for (const runId of await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })) await controller.advance(runId);
}

// The emergency-stop gates inside the controller. The stop marker can appear at any point between the
// start of a tick and the publication of a result, so every gate is checked at the point where its
// side effect happens, not only once at the start of the tick.

const task: TaskRef = { provider: "github", repository: "o/r", issue_number: 7 };
const policy: ModelDataPolicy = { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };
const REASON = "Emergency stop: suspected credential exposure";

class MemoryRunStore implements RunStore {
  readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return this.records.get(runId); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
}

class MemoryArtifacts implements RunArtifacts {
  readonly requests: RunRequest[] = [];
  constructor(private readonly result: unknown) {}
  async writeRequest(request: RunRequest): Promise<string> {
    this.requests.push(structuredClone(request));
    return `/artifacts/${request.run_id}/request.json`;
  }
  async readResult(): Promise<unknown> { return this.result; }
  async writeResult(): Promise<void> {}
}

class QueuedIssue implements IssueSource {
  readonly calls: string[] = [];
  readonly blocked: Array<{ message: string; idempotencyKey: string }> = [];
  readonly pullRequests: PullRequestInput[] = [];
  async listQueued(): Promise<TaskRef[]> { return this.blocked.length === 0 ? [task] : []; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "t", body: "b", comments: [] }; }
  async markQueued(): Promise<void> { this.calls.push("markQueued"); }
  async markRunning(): Promise<void> { this.calls.push("markRunning"); }
  async markNeedsInfo(): Promise<void> { this.calls.push("markNeedsInfo"); }
  async markBlocked(_task: TaskRef, message: string, idempotencyKey: string): Promise<void> {
    this.calls.push("markBlocked");
    this.blocked.push({ message, idempotencyKey });
  }
  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
    this.calls.push("publishPullRequest");
    this.pullRequests.push(input);
    return "https://example.test/o/r/pull/1";
  }
  async markDone(): Promise<void> { this.calls.push("markDone"); }
  async markSplitProposed(): Promise<void> { this.calls.push("markSplitProposed"); }
}

function build(result: unknown, stop: { reason?: string }) {
  const issue = new QueuedIssue();
  const runner = new FakeRunnerLauncher(result);
  const store = new MemoryRunStore();
  const controller = new Controller({
    issue,
    runner,
    store,
    artifacts: new MemoryArtifacts(result),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:runner",
    adapterVersions: { issue: "fake", runner: "fake" },
    limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 3 },
    workspace: (_task, runId) => ({ branch: `aidd/issue-7-${runId}`, artifact_dir: `/artifacts/${runId}` }),
    modelDataPolicy: () => policy,
    splitMessages: { pullRequest: () => ({ title: "t", body: "b" }), comment: () => "c" },
    createRunId: () => "run-1",
    emergencyStop: async () => stop.reason,
  });
  return { controller, issue, runner, store };
}

describe("emergency stop gates in the controller", () => {
  it("does not launch a runner when the stop marker appears after the tick started", async () => {
    const stop: { reason?: string } = {};
    const { controller, issue, runner, store } = build(succeededResult({ branch: "aidd/issue-7-run-1", pr: { title: "t", body: "b" } }), stop);
    // The marker is written after the tick has read its inputs and before the runner is launched.
    const fetch = vi.spyOn(issue, "fetchContext").mockImplementation(async () => {
      stop.reason = REASON;
      return { title: "t", body: "b", comments: [] };
    });

    await tick(controller);

    expect(fetch).toHaveBeenCalled();
    expect(runner.launches).toBe(0);
    expect(issue.calls).not.toContain("markRunning");
    expect(issue.blocked).toEqual([{ message: REASON, idempotencyKey: "run-1" }]);
    expect(store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });

  it("never publishes a pull request once the marker is present at publication time", async () => {
    const stop: { reason?: string } = {};
    const { controller, issue, runner, store } = build(succeededResult({ branch: "aidd/issue-7-run-1", pr: { title: "t", body: "b" } }), stop);
    // The stop lands after collect returns, which is the last point before publication.
    const collect = vi.spyOn(runner, "collect").mockImplementation(async (run) => {
      stop.reason = REASON;
      return FakeRunnerLauncher.prototype.collect.call(runner, run);
    });

    await tick(controller);

    expect(collect).toHaveBeenCalled();
    expect(issue.calls).not.toContain("publishPullRequest");
    expect(issue.calls).not.toContain("markDone");
    expect(issue.pullRequests).toEqual([]);
    expect(issue.blocked).toEqual([{ message: REASON, idempotencyKey: "run-1" }]);
    expect(store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });

  it("names the pull request in the block when the stop lands after the pull request was opened", async () => {
    const stop: { reason?: string } = {};
    const { controller, issue, store } = build(succeededResult({ branch: "aidd/issue-7-run-1", pr: { title: "t", body: "b" } }), stop);
    // The stop lands right after the pull request is published, so the block must tell the operator where it is.
    const publish = vi.spyOn(issue, "publishPullRequest").mockImplementation(async (taskRef, input) => {
      stop.reason = REASON;
      return QueuedIssue.prototype.publishPullRequest.call(issue, taskRef, input);
    });

    await tick(controller);

    expect(publish).toHaveBeenCalled();
    expect(issue.calls).not.toContain("markDone");
    expect(issue.blocked).toEqual([{
      message: `${REASON}; pull request https://example.test/o/r/pull/1 stays open`,
      idempotencyKey: "run-1",
    }]);
    expect(store.records.get("run-1")).toMatchObject({ state: "blocked", pull_request_url: "https://example.test/o/r/pull/1" });
  });

  it("blocks with the stop reason instead of the transient failure when reconcile fails during a stop", async () => {
    const stop: { reason?: string } = {};
    const { controller, issue, runner, store } = build(succeededResult({ branch: "aidd/issue-7-run-1", pr: { title: "t", body: "b" } }), stop);
    vi.spyOn(runner, "collect").mockImplementation(async () => {
      stop.reason = REASON;
      throw new Error("Docker daemon unavailable");
    });

    await expect(tick(controller)).resolves.toBeUndefined();

    expect(issue.blocked).toEqual([{ message: REASON, idempotencyKey: "run-1" }]);
    expect(store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });
});
