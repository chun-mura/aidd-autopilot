import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { describe, expect, it } from "vitest";
import {
  autopilotLedger,
  autopilotPullRequest,
  FakeCiSource,
  FakePullRequestSource,
  FOLLOW_UP_HEAD,
  followUpResult,
  MemoryLedgerStore,
} from "../../../fixtures/follow-up.js";
import { FakeRunnerLauncher, succeededResult } from "../../../fixtures/workflows/fake-runner.js";
import {
  Controller,
  defaultFollowUpPolicy,
  PullRequestHeadMovedError,
  type FollowUpLedger,
  type HostBudgets,
  type NotificationEvent,
  type Notifier,
  type IssueContext,
  type IssueSource,
  type PullRequestInput,
  type RepositoryConfigResolution,
  type RunArtifacts,
  type RunRecord,
  type RunStore,
  type TaskRef,
} from "../src/index.js";

// Follow-up runs through the controller: dispatch from the ledger, the worker's launch, and how a result is
// published on the pull request instead of the Issue.

const NOW = new Date("2026-11-30T02:00:00.000Z");
const BRANCH = "aidd/owner-repo-issue-7-run-1";

class MemoryRunStore implements RunStore {
  readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return structuredClone(this.records.get(runId)); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
  all(): RunRecord[] { return [...this.records.values()].map((record) => structuredClone(record)); }
}

class RecordingIssues implements IssueSource {
  readonly calls: string[] = [];
  queued: TaskRef[] = [];
  resumable: TaskRef[] = [];
  pullRequestUrl = "https://github.com/owner/repo/pull/12";
  async listQueued(): Promise<TaskRef[]> { return [...this.queued]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return [...this.resumable]; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(task: TaskRef): Promise<IssueContext> { return { title: `Issue ${task.issue_number}`, body: "body", comments: [] }; }
  async markQueued(task: TaskRef): Promise<void> { this.calls.push(`queued:${task.issue_number}`); }
  async markRunning(task: TaskRef): Promise<void> { this.calls.push(`running:${task.issue_number}`); }
  async markNeedsInfo(task: TaskRef): Promise<void> { this.calls.push(`needs-info:${task.issue_number}`); }
  async markBlocked(task: TaskRef): Promise<void> { this.calls.push(`blocked:${task.issue_number}`); }
  async publishPullRequest(task: TaskRef, _input: PullRequestInput): Promise<string> {
    this.calls.push(`publish:${task.issue_number}`);
    return this.pullRequestUrl;
  }
  async markDone(task: TaskRef): Promise<void> { this.calls.push(`done:${task.issue_number}`); }
  async markSplitProposed(task: TaskRef): Promise<void> { this.calls.push(`split:${task.issue_number}`); }
}

class Artifacts implements RunArtifacts {
  readonly requests: RunRequest[] = [];
  constructor(private readonly result: (runId: string) => unknown) {}
  async writeRequest(request: RunRequest): Promise<string> {
    this.requests.push(structuredClone(request));
    return `/artifacts/${request.run_id}/request.json`;
  }
  async readResult(runId: string): Promise<unknown> { return this.result(runId); }
  async writeResult(_result: RunResult): Promise<void> {}
}

function system(options: {
  result?: (runId: string) => unknown;
  runner?: FakeRunnerLauncher;
  stop?: { message?: string; after?: number };
  ledgers?: MemoryLedgerStore;
  repositoryConfig?: (repository: string) => RepositoryConfigResolution;
  budgets?: HostBudgets;
  /** Repositories with a model data policy (configured ones). Default: all. */
  configured?: string[];
  notifier?: Notifier;
  ci?: FakeCiSource;
} = {}) {
  const store = new MemoryRunStore();
  const issues = new RecordingIssues();
  const ledgers = options.ledgers ?? new MemoryLedgerStore();
  const pullRequests = new FakePullRequestSource();
  pullRequests.pullRequests.set(12, autopilotPullRequest());
  const result = options.result ?? ((runId: string) => followUpResult({ runId, branch: BRANCH, fixed: ["review-101"], rejected: ["comment-501"] }));
  const artifacts = new Artifacts(result);
  const runner = options.runner ?? new FakeRunnerLauncher((run: { run_id: string }) => result(run.run_id));
  let sequence = 1;
  let stopChecks = 0;
  const warnings: string[] = [];
  const controller = new Controller({
    issue: issues,
    runner,
    store,
    artifacts,
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:runner",
    adapterVersions: { issue: "fake", runner: "fake" },
    splitMessages: {
      pullRequest: ({ issue_number }) => ({ title: `split #${issue_number}`, body: "split" }),
      comment: ({ issue_number }) => `split #${issue_number}`,
    },
    limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 },
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: `/artifacts/${runId}` }),
    modelDataPolicy: (repository) => options.configured !== undefined && !options.configured.includes(repository)
      ? undefined
      : { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" },
    followUps: {
      ledger: ledgers, pullRequests, policy: defaultFollowUpPolicy(5), warn: (message) => warnings.push(message),
      ...(options.ci === undefined ? {} : { ci: options.ci }),
    },
    ...(options.notifier === undefined ? {} : { notifier: options.notifier }),
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
    emergencyStop: async () => {
      stopChecks += 1;
      return options.stop !== undefined && stopChecks > (options.stop.after ?? 0) ? options.stop.message ?? "drill" : undefined;
    },
    createRunId: () => `run-${++sequence}`,
    now: () => NOW,
  });
  return { controller, store, issues, ledgers, pullRequests, artifacts, runner, warnings };
}

function withReview(pullRequests: FakePullRequestSource): void {
  pullRequests.reviews.set(12, [{
    id: 101,
    author: "maintainer",
    body: "Please handle the empty case.",
    comments: [{ id: 501, path: "src/a.ts", line: 3, body: "Rename this." }],
  }]);
}

const dispatchAll = (controller: Controller, records: RunRecord[] = [], maxConcurrentRuns = 1) =>
  controller.dispatch({ records, owned: new Set(), maxConcurrentRuns });

/** The ledger as if its pull request had never been polled, so the next dispatch polls it at once. */
function withoutPoll(ledger: FollowUpLedger): FollowUpLedger {
  const { last_polled_at: _polled, ...rest } = ledger;
  return rest;
}

describe("follow-up ledger", () => {
  it("is created for the pull request an Issue run opened, before the Issue is marked done", async () => {
    const ledgers = new MemoryLedgerStore();
    const order: string[] = [];
    const save = ledgers.save.bind(ledgers);
    ledgers.save = async (ledger) => { order.push("ledger"); await save(ledger); };
    const { controller, issues } = system({
      ledgers,
      result: (runId) => succeededResult({ runId, branch: `aidd/${runId}`, pr: { title: "t", body: "b" } }),
    });
    const markDone = issues.markDone.bind(issues);
    issues.markDone = async (task) => { order.push("done"); await markDone(task); };
    issues.queued = [{ provider: "github", repository: "owner/repo", issue_number: 7 }];

    const [runId] = await dispatchAll(controller);
    await controller.advance(runId!);

    expect(order).toEqual(["ledger", "done"]);
    expect(ledgers.get("owner/repo", 12)).toMatchObject({
      number: 12, branch: `aidd/${runId}`, origin_run_id: runId, issue_number: 7, runs: [], consecutive_failures: { run: 0 },
    });
  });
});

describe("follow-up dispatch", () => {
  it("records a queued follow-up pinned to the pull request head, base, and branch", async () => {
    const { controller, store, ledgers, pullRequests, issues } = system();
    await ledgers.save(autopilotLedger());
    withReview(pullRequests);

    const dispatched = await dispatchAll(controller);

    expect(dispatched).toEqual(["run-2"]);
    const record = store.records.get("run-2")!;
    expect(record).toMatchObject({
      state: "queued",
      kind: "follow_up",
      follow_up: { pull_request: { number: 12 }, origin_run_id: "run-1", head_sha: FOLLOW_UP_HEAD, trigger: { event_ids: ["review:101"], review_ids: [101] } },
    });
    expect(record.request).toMatchObject({
      kind: "follow_up",
      task: { repository: "owner/repo", issue_number: 7 },
      workspace: { branch: BRANCH, base_branch: "main" },
      limits: { max_usd: 5 },
      follow_up: { head_sha: FOLLOW_UP_HEAD, findings: [] },
    });
    expect(ledgers.get("owner/repo", 12)).toMatchObject({ runs: [{ run_id: "run-2", event_ids: ["review:101"] }], last_polled_at: NOW.toISOString() });
    expect(issues.calls).toEqual([]);
  });

  it("holds a follow-up at a period cap, leaves its review unprocessed, and lowers its budget to the remainder", async () => {
    const held = system({ budgets: { daily_usd: 0.2, per_repository: {} } });
    await held.ledgers.save(autopilotLedger());
    withReview(held.pullRequests);

    expect(await dispatchAll(held.controller)).toEqual([]);
    expect(held.store.records.size).toBe(0);
    expect(held.ledgers.get("owner/repo", 12)).toMatchObject({ runs: [], last_polled_at: NOW.toISOString() });

    const lowered = system({ budgets: { daily_usd: 2, per_repository: {} } });
    await lowered.ledgers.save(autopilotLedger());
    withReview(lowered.pullRequests);

    expect(await dispatchAll(lowered.controller)).toEqual(["run-2"]);
    expect(lowered.store.records.get("run-2")?.request?.limits.max_usd).toBe(2);
  });

  it("starts nothing for a pull request without a trusted changes-requested review", async () => {
    const { controller, store, ledgers } = system();
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual([]);
    expect(store.all()).toEqual([]);
    expect(ledgers.get("owner/repo", 12)?.last_polled_at).toBe(NOW.toISOString());
  });

  it("does not poll again before the interval, nor while a follow-up is unfinished", async () => {
    const { controller, ledgers, pullRequests, store } = system();
    withReview(pullRequests);
    await ledgers.save(autopilotLedger({ last_polled_at: new Date(NOW.getTime() - 60_000).toISOString() }));
    expect(await dispatchAll(controller)).toEqual([]);
    expect(pullRequests.calls).toEqual([]);

    await ledgers.save(autopilotLedger());
    const [runId] = await dispatchAll(controller);
    await ledgers.save(withoutPoll(ledgers.get("owner/repo", 12)!));
    pullRequests.reviews.set(12, [...pullRequests.reviews.get(12)!, { id: 102, author: "maintainer", body: "more", comments: [] }]);
    expect(await dispatchAll(controller, store.all())).toEqual([]);
    expect(runId).toBe("run-2");
  });

  it("never starts the same event twice when the ledger write failed after the RunRecord was saved", async () => {
    const { controller, ledgers, pullRequests, store, warnings } = system();
    withReview(pullRequests);
    await ledgers.save(autopilotLedger());
    ledgers.failSaves = 1;

    // The recorded run still goes to a worker; the failed ledger write is reported, not thrown.
    expect(await dispatchAll(controller)).toEqual(["run-2"]);
    expect(warnings).toEqual([expect.stringContaining("ledger write failed")]);
    expect(store.all().map((record) => record.run_id)).toEqual(["run-2"]);

    // The run finished, and its RunRecord is all that names its event.
    store.records.set("run-2", { ...store.records.get("run-2")!, state: "succeeded", runner_cleanup_completed: true });
    expect(await dispatchAll(controller, store.all())).toEqual([]);
    expect(ledgers.get("owner/repo", 12)?.runs).toEqual([{ run_id: "run-2", event_ids: ["review:101"], outcome: "succeeded", consumed_usd: 0 }]);
  });

  it("dispatches a follow-up before a queued Issue and after an answered needs-info Issue", async () => {
    const { controller, ledgers, pullRequests, issues, store } = system();
    withReview(pullRequests);
    await ledgers.save(autopilotLedger());
    issues.resumable = [{ provider: "github", repository: "owner/repo", issue_number: 30 }];
    issues.queued = [{ provider: "github", repository: "owner/repo", issue_number: 40 }];

    const dispatched = await dispatchAll(controller, [], 2);

    expect(dispatched.map((runId) => store.records.get(runId)!.kind ?? `issue#${store.records.get(runId)!.request!.task.issue_number}`))
      .toEqual(["issue#30", "follow_up"]);
  });

  it("holds the repository's slot bound against follow-ups", async () => {
    const { controller, ledgers, pullRequests } = system();
    withReview(pullRequests);
    await ledgers.save(autopilotLedger());
    const running: RunRecord = {
      run_id: "busy", state: "running", state_changed_at: NOW.toISOString(), attempt: 0, workflow: { id: "aidd", version: "1" },
      runner_image_digest: "sha256:runner", adapter_versions: {},
    };
    expect(await dispatchAll(controller, [running], 1)).toEqual([]);
    expect(pullRequests.calls).toEqual([]);
  });

  it("halts at the run cap and comments once", async () => {
    const { controller, ledgers, pullRequests } = system();
    withReview(pullRequests);
    const runs = ["a", "b", "c"].map((runId) => ({ run_id: runId, event_ids: [`review:${runId}`], outcome: "succeeded" as const }));
    await ledgers.save(autopilotLedger({ runs }));

    expect(await dispatchAll(controller)).toEqual([]);
    expect(ledgers.get("owner/repo", 12)?.halted).toEqual({ reason: "max_runs", at: NOW.toISOString() });
    expect(await dispatchAll(controller)).toEqual([]);
    expect(pullRequests.comments).toEqual([{ number: 12, body: expect.stringContaining("上限 (3 回)"), key: "follow-up-halted:owner/repo#12:max_runs" }]);
  });

  it("keeps dispatching queued Issues when one ledger's pull request cannot be read", async () => {
    const { controller, ledgers, pullRequests, issues, warnings } = system();
    pullRequests.readPullRequest = async () => { throw new Error("GitHub 502"); };
    await ledgers.save(autopilotLedger());
    issues.queued = [{ provider: "github", repository: "owner/repo", issue_number: 30 }];

    const dispatched = await dispatchAll(controller, [], 2);

    expect(dispatched).toHaveLength(1);
    expect(warnings).toEqual([expect.stringContaining("owner/repo#12 skipped this tick")]);
    expect(warnings[0]).toContain("GitHub 502");
  });

  it("leaves a ledger of an unconfigured repository unread and goes on with the rest", async () => {
    const { controller, ledgers, pullRequests, store } = system({ configured: ["owner/repo"] });
    withReview(pullRequests);
    await ledgers.save(autopilotLedger({ repository: "owner/removed", number: 99 }));
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual(["run-2"]);
    expect(pullRequests.calls).not.toContain("read:99");
    expect(ledgers.get("owner/removed", 99)).toEqual(autopilotLedger({ repository: "owner/removed", number: 99 }));
    expect(store.records.get("run-2")?.follow_up?.pull_request.number).toBe(12);
  });

  it("still closes a halted ledger once its pull request is merged, and dispatches nothing for it", async () => {
    const { controller, ledgers, pullRequests, store } = system();
    withReview(pullRequests);
    const halted = autopilotLedger({ halted: { reason: "max_runs", at: "2026-11-29T00:00:00.000Z" } });
    await ledgers.save(halted);

    expect(await dispatchAll(controller)).toEqual([]);
    expect(ledgers.get("owner/repo", 12)).toMatchObject({ halted: halted.halted, last_polled_at: NOW.toISOString() });
    expect(ledgers.get("owner/repo", 12)?.closed).toBeUndefined();

    pullRequests.pullRequests.set(12, autopilotPullRequest({ state: "closed", merged: true }));
    await ledgers.save(withoutPoll(ledgers.get("owner/repo", 12)!));
    expect(await dispatchAll(controller)).toEqual([]);
    expect(ledgers.get("owner/repo", 12)?.closed).toEqual({ at: NOW.toISOString() });
    expect(store.records.size).toBe(0);
    expect(pullRequests.comments).toEqual([]);
  });

  it("comments on a conflict once per head and base, and starts nothing", async () => {
    const { controller, ledgers, pullRequests, store } = system();
    withReview(pullRequests);
    pullRequests.pullRequests.set(12, autopilotPullRequest({ mergeable_state: "dirty" }));
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual([]);
    await ledgers.save(withoutPoll(ledgers.get("owner/repo", 12)!));
    expect(await dispatchAll(controller)).toEqual([]);

    expect(store.all()).toEqual([]);
    expect(pullRequests.comments.map((comment) => comment.key)).toEqual([`follow-up-conflict:owner/repo#12:${FOLLOW_UP_HEAD}:${"b".repeat(40)}`]);
    expect(ledgers.get("owner/repo", 12)?.halted).toBeUndefined();
  });

  it("closes the ledger of a merged pull request", async () => {
    const { controller, ledgers, pullRequests } = system();
    pullRequests.pullRequests.set(12, autopilotPullRequest({ state: "closed", merged: true }));
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual([]);
    expect(ledgers.get("owner/repo", 12)?.closed).toEqual({ at: NOW.toISOString() });
  });
});

describe("CI follow-ups", () => {
  const NEXT_HEAD = "d".repeat(40);

  it("records a follow-up for a settled CI failure on the head, with its runs and signature", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const { controller, store, ledgers } = system({ ci });
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual(["run-2"]);
    expect(store.records.get("run-2")?.follow_up?.trigger).toMatchObject({
      event_ids: [`ci:${FOLLOW_UP_HEAD}`], review_ids: [], ci: { head_sha: FOLLOW_UP_HEAD, run_ids: [9], repeats: 0 },
    });
    // Nothing counts until the run has run.
    expect(ledgers.get("owner/repo", 12)).not.toHaveProperty("last_ci_signature");
    expect(ledgers.get("owner/repo", 12)?.consecutive_failures).toEqual({ run: 0 });
  });

  it("counts a CI attempt once it ran, and not when it was superseded before launch", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const ran = system({ ci, result: (runId) => followUpResult({ runId, branch: BRANCH, fixed: ["ci-77"] }) });
    await ran.ledgers.save(autopilotLedger());
    const [first] = await dispatchAll(ran.controller);
    await ran.controller.advance(first!);
    await dispatchAll(ran.controller, ran.store.all());
    expect(ran.ledgers.get("owner/repo", 12)).toMatchObject({
      last_ci_signature: expect.stringMatching(/^[0-9a-f]{64}$/), consecutive_failures: { ci: 0 },
    });

    const superseded = system({ ci });
    await superseded.ledgers.save(autopilotLedger());
    const [second] = await dispatchAll(superseded.controller);
    // The head moves before the worker starts: the run starts nothing.
    superseded.pullRequests.pullRequests.set(12, autopilotPullRequest({ head: { ref: BRANCH, sha: "e".repeat(40), repository: "owner/repo" } }));
    await superseded.controller.advance(second!);
    await dispatchAll(superseded.controller, superseded.store.all());
    expect(superseded.store.records.get(second!)?.follow_up?.superseded).toBe(true);
    expect(superseded.ledgers.get("owner/repo", 12)).not.toHaveProperty("last_ci_signature");
    expect(superseded.ledgers.get("owner/repo", 12)?.consecutive_failures).toEqual({ run: 0 });
  });

  it("does not halt early when the attempts on a repeated failure were superseded", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const f = system({ ci });
    await f.ledgers.save(autopilotLedger());
    // Two dispatches of the same failure, each superseded before it ran.
    for (const moved of ["e".repeat(40), "f".repeat(40)]) {
      const [runId] = await dispatchAll(f.controller, f.store.all());
      f.pullRequests.pullRequests.set(12, autopilotPullRequest({ head: { ref: BRANCH, sha: moved, repository: "owner/repo" } }));
      await f.controller.advance(runId!);
      f.pullRequests.pullRequests.set(12, autopilotPullRequest());
      await f.ledgers.save(withoutPoll(f.ledgers.get("owner/repo", 12)!));
    }

    const [third] = await dispatchAll(f.controller, f.store.all());
    expect(f.ledgers.get("owner/repo", 12)?.halted).toBeUndefined();
    expect(f.store.records.get(third!)?.follow_up?.trigger.ci).toMatchObject({ repeats: 0 });
  });

  it("starts nothing while CI is still running, or after it passed", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    ci.runs.get(FOLLOW_UP_HEAD)![0]!.status = "in_progress";
    const running = system({ ci });
    await running.ledgers.save(autopilotLedger());
    expect(await dispatchAll(running.controller)).toEqual([]);

    ci.runs.get(FOLLOW_UP_HEAD)![0]!.status = "completed";
    ci.runs.get(FOLLOW_UP_HEAD)![0]!.conclusion = "success";
    const passed = system({ ci });
    await passed.ledgers.save(autopilotLedger());
    expect(await dispatchAll(passed.controller)).toEqual([]);
  });

  it("gives the run the failed job and its bounded log tail as an untrusted ci finding", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD, { log: "npm test\nexpected 1 to be 2" });
    const f = system({ ci, result: (runId) => followUpResult({ runId, branch: BRANCH, fixed: ["ci-77"] }) });
    await f.ledgers.save(autopilotLedger());
    const [runId] = await dispatchAll(f.controller);

    await f.controller.advance(runId!);

    expect(f.artifacts.requests[0]!.follow_up!.findings).toEqual([{
      id: "ci-77", kind: "ci", body: "Workflow: ci\nJob: test\nConclusion: failure\nLog (last part):\nnpm test\nexpected 1 to be 2",
    }]);
    expect(f.store.records.get(runId!)?.state).toBe("succeeded");
    expect(f.pullRequests.comments).toEqual([expect.objectContaining({ body: expect.stringContaining("### ci-77") })]);
  });

  it("never starts a second follow-up for the same head sha, and follows the next head's failure", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const f = system({ ci, result: (runId) => followUpResult({ runId, branch: BRANCH, fixed: ["ci-77"] }) });
    await f.ledgers.save(autopilotLedger());
    const [first] = await dispatchAll(f.controller);
    await f.controller.advance(first!);

    await f.ledgers.save(withoutPoll(f.ledgers.get("owner/repo", 12)!));
    expect(await dispatchAll(f.controller, f.store.all())).toEqual([]);

    // The follow-up's own push moved the head; the same job fails there again.
    f.pullRequests.pullRequests.set(12, autopilotPullRequest({ head: { ref: BRANCH, sha: NEXT_HEAD, repository: "owner/repo" } }));
    ci.failOn(NEXT_HEAD, { runId: 10, jobId: 78 });
    await f.ledgers.save(withoutPoll(f.ledgers.get("owner/repo", 12)!));
    const [second] = await dispatchAll(f.controller, f.store.all());
    expect(f.store.records.get(second!)?.follow_up?.trigger.ci).toMatchObject({ head_sha: NEXT_HEAD, repeats: 1 });
  });

  it("halts the pull request once the same failure has come back the limit's number of times", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const { controller, ledgers, pullRequests, store } = system({ ci });
    const signature = (await (async () => {
      const probe = system({ ci });
      await probe.ledgers.save(autopilotLedger());
      const [runId] = await dispatchAll(probe.controller);
      return probe.store.records.get(runId!)!.follow_up!.trigger.ci!.signature;
    })());
    await ledgers.save(autopilotLedger({ last_ci_signature: signature, consecutive_failures: { run: 0, ci: 1 } }));

    expect(await dispatchAll(controller)).toEqual([]);
    expect(store.records.size).toBe(0);
    expect(ledgers.get("owner/repo", 12)?.halted?.reason).toBe("ci_repeated");
    expect(pullRequests.comments).toEqual([expect.objectContaining({ key: "follow-up-halted:owner/repo#12:ci_repeated" })]);
  });

  it("still dispatches a review follow-up, and counts the poll, when the Actions API refuses", async () => {
    const ci = new FakeCiSource();
    ci.failure = new Error("GitHub 403: Resource not accessible by integration");
    const { controller, ledgers, pullRequests, store, warnings } = system({ ci });
    withReview(pullRequests);
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual(["run-2"]);
    expect(store.records.get("run-2")?.follow_up?.trigger).toEqual({ event_ids: ["review:101"], review_ids: [101] });
    expect(ledgers.get("owner/repo", 12)?.last_polled_at).toBe(NOW.toISOString());
    expect(warnings).toEqual([expect.stringContaining("CI of owner/repo#12 could not be read")]);
  });

  it("counts the poll when the Actions API refuses and there is no review", async () => {
    const ci = new FakeCiSource();
    ci.failure = new Error("GitHub 403");
    const { controller, ledgers } = system({ ci });
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual([]);
    expect(ledgers.get("owner/repo", 12)?.last_polled_at).toBe(NOW.toISOString());
  });

  it("goes on with the review findings when the failed jobs cannot be read at launch", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const f = system({ ci });
    withReview(f.pullRequests);
    await f.ledgers.save(autopilotLedger());
    const [runId] = await dispatchAll(f.controller);
    ci.failure = new Error("GitHub 502");

    await f.controller.advance(runId!);

    expect(f.artifacts.requests[0]!.follow_up!.findings.map((finding) => finding.id)).toEqual(["review-101", "comment-501"]);
    expect(f.warnings).toEqual([expect.stringContaining("goes on without them")]);
  });

  it("reads no CI when the repository turns CI follow-ups off", async () => {
    const ci = new FakeCiSource();
    ci.failOn(FOLLOW_UP_HEAD);
    const { controller, ledgers } = system({
      ci,
      repositoryConfig: () => ({
        ok: true, blob_sha: "b".repeat(40), base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 },
        follow_up: { ...defaultFollowUpPolicy(5), ci: false },
      }),
    });
    await ledgers.save(autopilotLedger());

    expect(await dispatchAll(controller)).toEqual([]);
    expect(ci.calls).toEqual([]);
  });
});

describe("follow-up worker", () => {
  async function dispatched(options: Parameters<typeof system>[0] = {}) {
    const fixture = system(options);
    withReview(fixture.pullRequests);
    await fixture.ledgers.save(autopilotLedger());
    const [runId] = await dispatchAll(fixture.controller);
    return { ...fixture, runId: runId! };
  }

  it("adds commits to the same pull request, replies to each finding, and never marks the Issue", async () => {
    const f = await dispatched();

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)).toMatchObject({ state: "succeeded", consumed_usd: 0.5 });
    expect(f.artifacts.requests[0]!.follow_up!.findings.map((finding) => finding.id)).toEqual(["review-101", "comment-501"]);
    expect(f.issues.calls).toEqual([]);
    expect(f.pullRequests.calls.filter((call) => call.startsWith("running:"))).toEqual(["running:12:true", "running:12:false"]);
    expect(f.pullRequests.replies).toEqual([{
      number: 12, commentId: 501, key: `follow-up-reply:${f.runId}:comment-501`,
      body: expect.stringContaining("**rejected**"),
    }]);
    expect(f.pullRequests.comments).toEqual([{
      number: 12, key: `follow-up-reply:${f.runId}:reviews`, body: expect.stringContaining(`**fixed**: \`${"c".repeat(12)}\``),
    }]);
  });

  it("pins the repository's verify commands and blocks a success whose harness verification is missing", async () => {
    const verify = { commands: ["npm test"], timeout_seconds: 300 };
    const f = await dispatched({
      repositoryConfig: () => ({ ok: true, blob_sha: "b".repeat(40), base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 }, verify,
        reviewRisk: { mode: "label", high_risk_paths: ["src/**"] } }),
    });

    await f.controller.advance(f.runId);

    expect(f.artifacts.requests[0]!.verify).toEqual(verify);
    // A follow-up carries no review_risk: it runs no risk phase and applies no risk label.
    expect(f.artifacts.requests[0]!.review_risk).toBeUndefined();
    expect(f.store.records.get(f.runId)).toMatchObject({
      state: "blocked",
      block_reason: expect.stringContaining("Harness verification did not pass"),
    });
    expect(f.pullRequests.replies).toEqual([]);
    expect(f.pullRequests.comments).toEqual([expect.objectContaining({ key: `follow-up-blocked:${f.runId}` })]);
  });

  it("carries no knowledge settings even when the repository enables knowledge proposals", async () => {
    const f = await dispatched({
      repositoryConfig: () => ({ ok: true, blob_sha: "b".repeat(40), base_branch: "main", limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 2 },
        knowledge: { enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5, max_open_pull_requests: 1 } }),
    });

    await f.controller.advance(f.runId);

    // Without request.knowledge the workflow runs no knowledge phase and the runner writes, checks, and pushes no knowledge branch.
    expect(f.artifacts.requests[0]!.knowledge).toBeUndefined();
  });

  it("answers without commits on a no_changes result", async () => {
    const f = await dispatched({ result: (runId) => followUpResult({ runId, branch: BRANCH, status: "no_changes", rejected: ["review-101", "comment-501"] }) });

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)?.state).toBe("succeeded");
    expect(f.pullRequests.replies).toHaveLength(1);
    expect(f.pullRequests.comments).toHaveLength(1);
  });

  it("blocks a result whose dispositions do not match the findings, on the pull request", async () => {
    const f = await dispatched({ result: (runId) => followUpResult({ runId, branch: BRANCH, fixed: ["review-101"] }) });

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)).toMatchObject({ state: "blocked", block_reason: expect.stringContaining("Invalid run result") });
    expect(f.pullRequests.comments).toEqual([expect.objectContaining({ key: `follow-up-blocked:${f.runId}` })]);
    expect(f.pullRequests.replies).toEqual([]);
    expect(f.issues.calls).toEqual([]);
  });

  it("reports a blocked result on the pull request and leaves the Issue labels alone", async () => {
    const f = await dispatched({
      result: (runId) => ({ schema_version: 1, run_id: runId, status: "blocked", finished_at: NOW.toISOString(), artifacts: { message: "verification failed" } }),
    });

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)).toMatchObject({ state: "blocked", block_reason: "verification failed" });
    expect(f.pullRequests.comments).toEqual([expect.objectContaining({ body: expect.stringContaining("verification failed") })]);
    expect(f.pullRequests.calls).toContain("running:12:false");
    expect(f.issues.calls).toEqual([]);
  });

  it("sends the blocked notification with the fixed code text, not the model's message", async () => {
    const events: NotificationEvent[] = [];
    const f = await dispatched({
      notifier: { notify: async (event) => { events.push(event); } },
      result: (runId) => ({ schema_version: 1, run_id: runId, status: "failed", finished_at: NOW.toISOString(), artifacts: { message: "model text" } }),
    });

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)?.state).toBe("failed");
    expect(events).toEqual([expect.objectContaining({ type: "blocked", id: `${f.runId}:blocked`, reason_code: "workflow_failed" })]);
    expect(JSON.stringify(events)).not.toContain("model text");
  });

  it("starts nothing and gives the event back when the head moved after dispatch", async () => {
    const f = await dispatched();
    f.pullRequests.pullRequests.set(12, autopilotPullRequest({ head: { ref: BRANCH, sha: "e".repeat(40), repository: "owner/repo" } }));

    await f.controller.advance(f.runId);

    expect(f.runner.launches).toBe(0);
    expect(f.store.records.get(f.runId)).toMatchObject({ state: "blocked", follow_up: { superseded: true } });
    expect(f.pullRequests.comments).toEqual([]);
    await f.ledgers.save(withoutPoll(f.ledgers.get("owner/repo", 12)!));
    expect(await dispatchAll(f.controller, f.store.all())).toEqual(["run-3"]);
    expect(f.store.records.get("run-3")?.follow_up?.head_sha).toBe("e".repeat(40));
  });

  it("supersedes the run when the launcher finds the head moved while preparing the workspace", async () => {
    const f = await dispatched({ runner: new FakeRunnerLauncher(undefined, { launchError: new PullRequestHeadMovedError() }) });

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)).toMatchObject({ state: "blocked", follow_up: { superseded: true } });
    expect(f.pullRequests.comments).toEqual([]);
    expect(f.pullRequests.calls.filter((call) => call.startsWith("running:"))).toEqual(["running:12:true", "running:12:false"]);
  });

  it("neither publishes nor replies once an emergency stop is in force", async () => {
    // The first check is launch's; the stop lands while the run is in flight.
    const f = await dispatched({ stop: { message: "drill", after: 1 } });

    await f.controller.advance(f.runId);

    expect(f.store.records.get(f.runId)).toMatchObject({ state: "blocked", block_reason: "drill" });
    expect(f.pullRequests.replies).toEqual([]);
    expect(f.pullRequests.comments).toEqual([expect.objectContaining({ key: `follow-up-blocked:${f.runId}` })]);
  });

  it("does not launch a follow-up under a stop that was in force before launch", async () => {
    const f = await dispatched({ stop: { message: "drill" } });

    await f.controller.advance(f.runId);

    expect(f.runner.launches).toBe(0);
    expect(f.store.records.get(f.runId)?.state).toBe("blocked");
  });

  it("counts a failed follow-up, and halts the pull request after the consecutive failure limit", async () => {
    const f = await dispatched({
      result: (runId) => ({ schema_version: 1, run_id: runId, status: "failed", finished_at: NOW.toISOString(), artifacts: { message: "x" } }),
    });
    await f.controller.advance(f.runId);
    f.ledgers.ledgers.set("owner/repo#12", { ...withoutPoll(f.ledgers.get("owner/repo", 12)!), consecutive_failures: { run: 1 } });
    f.pullRequests.reviews.set(12, [...f.pullRequests.reviews.get(12)!, { id: 102, author: "maintainer", body: "again", comments: [] }]);

    expect(await dispatchAll(f.controller, f.store.all())).toEqual([]);
    expect(f.ledgers.get("owner/repo", 12)).toMatchObject({ consecutive_failures: { run: 2 }, halted: { reason: "consecutive_failures" } });
  });

  it("keeps the pull request branch on a retry", async () => {
    // The first execution (run-2) fails retryably; the retry gets its own execution id.
    const f = await dispatched({
      result: (runId) => runId === "run-2"
        ? { schema_version: 1, run_id: runId, status: "failed", finished_at: NOW.toISOString(), artifacts: { failure_kind: "retryable_model", total_cost: "0" } }
        : followUpResult({ runId, branch: BRANCH, fixed: ["review-101"], rejected: ["comment-501"] }),
    });
    await f.controller.advance(f.runId);
    const waiting = f.store.records.get(f.runId)!;
    expect(waiting.state).toBe("retry_wait");
    const { next_attempt_at: _due, ...due } = waiting;
    f.store.records.set(f.runId, due);

    await f.controller.advance(f.runId);

    expect(f.artifacts.requests.at(-1)!.workspace.branch).toBe(BRANCH);
    expect(f.store.records.get(f.runId)?.state).toBe("succeeded");
  });
});

describe("Issue runs", () => {
  it("refuse a no_changes result", async () => {
    const { controller, issues, store } = system({
      result: (runId) => ({ schema_version: 1, run_id: runId, status: "no_changes", finished_at: NOW.toISOString(), artifacts: {} }),
    });
    issues.queued = [{ provider: "github", repository: "owner/repo", issue_number: 7 }];
    const [runId] = await dispatchAll(controller);

    await controller.advance(runId!);

    expect(store.records.get(runId!)).toMatchObject({ state: "blocked", block_reason: expect.stringContaining("no_changes") });
    expect(issues.calls).toContain("blocked:7");
  });
});
