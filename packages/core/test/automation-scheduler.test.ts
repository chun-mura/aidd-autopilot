import { describe, expect, it } from "vitest";
import {
  AutomationScheduler,
  RecordBudgetLedger,
  type AutomationIssueSink,
  type AutomationPreflight,
  type AutomationState,
  type AutomationStateStore,
  type FireRecord,
  type FireStore,
  type NotificationEvent,
  type PendingAutomationIssue,
  type PreflightOutcome,
  type RepositoryConfigResolution,
  type ResolvedAutomation,
  type RunRecord,
  type WorkflowRunSummary,
} from "../src/index.js";

const repository = "owner/repo";
const weekly: ResolvedAutomation = {
  id: "weekly",
  trigger: { kind: "schedule", cron: "0 * * * *" },
  issue: { title_template: "deps {{trigger.slot}}", body_template: "update" },
  limits: { max_fires_per_hour: 1, max_concurrent: 1, max_usd: 2 },
};

class MemoryStates implements AutomationStateStore {
  readonly states = new Map<string, AutomationState>();
  async load(repo: string, id: string) { return structuredClone(this.states.get(`${repo}:${id}`)); }
  async update(repo: string, id: string, change: (current: AutomationState | undefined) => AutomationState | undefined) {
    const next = change(structuredClone(this.states.get(`${repo}:${id}`)));
    if (next === undefined) this.states.delete(`${repo}:${id}`);
    else this.states.set(`${repo}:${id}`, structuredClone(next));
  }
  async list() { return [...this.states.values()].map((state) => structuredClone(state)); }
  async remove(repo: string, id: string) { this.states.delete(`${repo}:${id}`); }
}

class MemoryFires implements FireStore {
  readonly records = new Map<string, FireRecord>();
  async load(id: string) { return structuredClone(this.records.get(id)); }
  async save(record: FireRecord) { this.records.set(record.fire_id, structuredClone(record)); }
  async list() { return [...this.records.values()].map((record) => structuredClone(record)); }
}

class FakeIssues implements AutomationIssueSink {
  pending: PendingAutomationIssue[] = [];
  readonly created: Array<{ title: string; body: string; fire_id: string }> = [];
  async listPendingAutomationIssues() { return this.pending; }
  async createAutomationIssue(input: { fire_id: string; title: string; body: string }) {
    this.created.push({ title: input.title, body: input.body, fire_id: input.fire_id });
    return 40 + this.created.length;
  }
}

class FakePreflight implements AutomationPreflight {
  readonly calls: string[] = [];
  outcome: PreflightOutcome | Error = { exit_code: 0, timed_out: false, output_tail: "" };
  onRun: () => Promise<void> = async () => undefined;
  async prepare(input: { fire_id: string }) { this.calls.push(`prepare:${input.fire_id}`); }
  async run(input: { fire_id: string }) {
    this.calls.push(`run:${input.fire_id}`);
    await this.onRun();
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
  async cleanup(fireId: string) { this.calls.push(`cleanup:${fireId}`); }
}

function fixture(options: { automation?: ResolvedAutomation; automations?: ResolvedAutomation[]; capConfigured?: boolean; ciRuns?: WorkflowRunSummary[] } = {}) {
  let now = new Date("2026-11-30T10:00:00Z");
  let stop: string | undefined;
  let sequence = 0;
  const states = new MemoryStates();
  const fires = new MemoryFires();
  const issues = new FakeIssues();
  const preflight = new FakePreflight();
  const events: NotificationEvent[] = [];
  const resolution: RepositoryConfigResolution = {
    ok: true,
    base_branch: "main",
    limits: { max_usd: 5, max_wall_clock_seconds: 600, max_attempts: 1 },
    blob_sha: null,
    automations: options.automations ?? [options.automation ?? weekly],
  };
  const scheduler = new AutomationScheduler({
    states,
    fires,
    issues,
    workflowRuns: { listCompletedRuns: async () => options.ciRuns ?? [], listFailedJobNames: async () => ["unit tests", "@team <b>"] },
    preflight,
    repositories: [repository],
    repositoryConfig: () => resolution,
    automationCapConfigured: options.capConfigured ?? true,
    catchUpWindowMinutes: 60,
    emergencyStop: async () => stop,
    notifier: { notify: async (event) => { events.push(event); } },
    createFireId: () => `fire-${++sequence}`,
    now: () => now,
  });
  const ledger = (records = [] as never[]) => new RecordBudgetLedger({ global: {}, repository: () => ({}), automation: { daily_usd: 10 } }, records);
  const slots = (free = 1) => ({ free, activeByRepository: new Map<string, number>(), repositoryBound: () => Number.POSITIVE_INFINITY });
  return {
    scheduler, states, fires, issues, preflight, events,
    setNow: (iso: string) => { now = new Date(iso); },
    setStop: (message: string | undefined) => { stop = message; },
    evaluate: (free = 1, dryRun = false, ledgerOverride?: RecordBudgetLedger) => scheduler.evaluate({ ledger: ledgerOverride ?? ledger(), records: [], slots: slots(free), dryRun }),
    state: () => states.states.get(`${repository}:weekly`),
  };
}

describe("AutomationScheduler.evaluate", () => {
  it("initializes a new automation without firing, then fires once for the next slot and pins the Issue", async () => {
    const f = fixture();
    expect((await f.evaluate()).decisions).toEqual([{ repository, automation_id: "weekly", outcome: "initialized" }]);
    expect(f.fires.records.size).toBe(0);

    f.setNow("2026-11-30T11:05:00Z");
    const evaluation = await f.evaluate();
    expect(evaluation.fire_ids).toEqual(["fire-1"]);
    expect(f.fires.records.get("fire-1")).toMatchObject({
      state: "queued",
      trigger_key: "schedule:2026-11-30T11:00:00.000Z",
      base_branch: "main",
      issue: { title: "deps 2026-11-30T11:00:00.000Z" },
    });
    expect(f.state()).toMatchObject({ last_slot: "2026-11-30T11:00:00.000Z", fires: ["2026-11-30T11:05:00.000Z"], last_fire: { fire_id: "fire-1" } });
    expect((await f.evaluate()).decisions[0]!.outcome).toBe("idle");
  });

  it("waits without advancing when no slot is free, and fires on a later tick", async () => {
    const f = fixture();
    await f.evaluate();
    f.setNow("2026-11-30T11:05:00Z");
    expect((await f.evaluate(0)).decisions[0]).toMatchObject({ outcome: "waiting_for_slot" });
    expect(f.state()?.last_slot).toBe("2026-11-30T10:00:00.000Z");
    expect((await f.evaluate(1)).fire_ids).toEqual(["fire-1"]);
  });

  it("discards a fire over the hourly limit, records why, and notifies", async () => {
    const f = fixture({ automation: { ...weekly, trigger: { kind: "schedule", cron: "*/10 * * * *" } } });
    await f.evaluate();
    f.setNow("2026-11-30T10:10:00Z");
    expect((await f.evaluate()).fire_ids).toEqual(["fire-1"]);
    f.issues.pending = [];
    f.fires.records.set("fire-1", { ...f.fires.records.get("fire-1")!, state: "issue_created" });
    f.setNow("2026-11-30T10:20:00Z");
    expect((await f.evaluate()).decisions[0]).toMatchObject({ outcome: "rate_limited", trigger_key: "schedule:2026-11-30T10:20:00.000Z" });
    expect(f.state()).toMatchObject({ last_slot: "2026-11-30T10:20:00.000Z", discarded: [{ reason: "rate_limited" }] });
    expect(f.events).toEqual([expect.objectContaining({ type: "automation_discarded", reason: "rate_limited", repository, automation_id: "weekly" })]);
    expect(f.fires.records.size).toBe(1);
  });

  it("discards a fire while the automation's last Issue has not reached a pull request", async () => {
    const f = fixture();
    await f.evaluate();
    f.issues.pending = [{ issue_number: 7, automation_id: "weekly", fire_id: "fire-0" }];
    f.setNow("2026-11-30T11:00:00Z");
    expect((await f.evaluate()).decisions[0]!.outcome).toBe("concurrency_limited");
    expect(f.fires.records.size).toBe(0);
  });

  it("discards a fire the automation period cap has no room for", async () => {
    const f = fixture();
    await f.evaluate();
    f.setNow("2026-11-30T11:00:00Z");
    const exhausted = new RecordBudgetLedger({ global: {}, repository: () => ({}), automation: { daily_usd: 0.1 } }, []);
    expect((await f.evaluate(1, false, exhausted)).decisions[0]!.outcome).toBe("budget_exhausted");
    expect(f.state()?.discarded).toEqual([expect.objectContaining({ reason: "budget_exhausted" })]);
  });

  it("decides nothing and keeps no state when the host sets no automation cap", async () => {
    const f = fixture({ capConfigured: false });
    expect((await f.evaluate()).decisions[0]!.outcome).toBe("automation_budget_not_configured");
    expect(f.states.states.size).toBe(0);
  });

  it("decides nothing and moves no state under an emergency stop; after resume it fires at most once", async () => {
    const f = fixture({ automation: { ...weekly, trigger: { kind: "schedule", cron: "*/10 * * * *" } } });
    await f.evaluate();
    f.setStop("Emergency stop: drill");
    f.setNow("2026-11-30T10:35:00Z");
    expect(await f.evaluate()).toEqual({ fire_ids: [], decisions: [], failures: [] });
    expect(f.state()?.last_slot).toBe("2026-11-30T10:00:00.000Z");
    f.setStop(undefined);
    expect((await f.evaluate()).fire_ids).toEqual(["fire-1"]);
    expect(f.fires.records.size).toBe(1);
  });

  it("repairs the state from a fire record written before a crash instead of firing twice", async () => {
    const f = fixture();
    await f.evaluate();
    f.setNow("2026-11-30T11:00:00Z");
    await f.evaluate();
    // The crash: the record was saved, the state was not.
    f.states.states.set(`${repository}:weekly`, { ...f.state()!, last_slot: "2026-11-30T10:00:00.000Z", fires: [] });
    expect((await f.evaluate()).decisions[0]).toMatchObject({ outcome: "already_fired", fire_id: "fire-1" });
    expect(f.fires.records.size).toBe(1);
    expect(f.state()?.last_slot).toBe("2026-11-30T11:00:00.000Z");
  });

  it("writes nothing in a dry run", async () => {
    const f = fixture();
    await f.evaluate();
    f.setNow("2026-11-30T11:00:00Z");
    const before = structuredClone(f.state());
    expect((await f.evaluate(1, true)).decisions[0]).toMatchObject({ outcome: "fired" });
    expect(f.fires.records.size).toBe(0);
    expect(f.state()).toEqual(before);
  });

  describe("pre-fire budget reservations", () => {
    const second: ResolvedAutomation = { ...weekly, id: "nightly" };
    const capped = () => new RecordBudgetLedger({ global: {}, repository: () => ({}), automation: { daily_usd: 2.4 } }, []);
    async function due(f: ReturnType<typeof fixture>): Promise<void> {
      await f.evaluate(5);
      f.setNow("2026-11-30T11:00:00Z");
    }

    it("reserves each fire in the same tick, so a second automation cannot fire on the same remaining budget", async () => {
      const f = fixture({ automations: [weekly, second] });
      await due(f);

      const evaluation = await f.evaluate(5, false, capped());

      expect(evaluation.decisions.map((decision) => decision.outcome)).toEqual(["fired", "budget_exhausted"]);
      expect(f.fires.records.size).toBe(1);
    });

    it("counts an in-flight fire of another automation as reserved", async () => {
      const f = fixture({ automations: [weekly, second] });
      await due(f);
      await f.fires.save({
        fire_id: "fire-0", repository, automation_id: "nightly", state: "preflight",
        created_at: "2026-11-30T10:59:00.000Z", state_changed_at: "2026-11-30T10:59:00.000Z", trigger_key: "schedule:x",
        trigger: { kind: "schedule", automation_id: "nightly", slot: "2026-11-30T10:00:00.000Z" }, base_branch: "main", issue: { title: "t", body: "b" },
      });

      const evaluation = await f.evaluate(5, false, capped());

      expect(evaluation.decisions.find((decision) => decision.automation_id === "weekly")?.outcome).toBe("budget_exhausted");
    });

    it("counts an automation Issue not dispatched yet as reserved, but not one whose run is already in the records", async () => {
      const f = fixture({ automations: [{ ...weekly, limits: { ...weekly.limits, max_concurrent: 5 } }] });
      await due(f);
      f.issues.pending = [{ issue_number: 7, automation_id: "nightly", fire_id: "fire-0" }];
      expect((await f.evaluate(5, false, capped())).decisions[0]!.outcome).toBe("budget_exhausted");

      // With the Issue's unfinished run already recorded (and counted by the ledger from its RunRecord), the pending Issue reserves nothing more.
      expect(await outcomeWithRecord("running")).toBe("fired");
    });

    it("reserves a pending automation Issue whose recorded runs are all finished, since its next run is not counted yet", async () => {
      // A finished run charges only what it spent; an Issue labeled for another run will spend again.
      expect(await outcomeWithRecord("succeeded")).toBe("budget_exhausted");
    });

    async function outcomeWithRecord(state: RunRecord["state"]): Promise<string> {
      const g = fixture({ automations: [{ ...weekly, limits: { ...weekly.limits, max_concurrent: 5 } }] });
      await due(g);
      g.issues.pending = [{ issue_number: 7, automation_id: "nightly", fire_id: "fire-0" }];
      const run = { run_id: "r", state, state_changed_at: "2026-11-29T00:00:00Z", request: { task: { provider: "github", repository, issue_number: 7 } } } as unknown as RunRecord;
      const evaluation = await g.scheduler.evaluate({
        ledger: capped(), records: [run], slots: { free: 5, activeByRepository: new Map(), repositoryBound: () => Number.POSITIVE_INFINITY },
      });
      return evaluation.decisions[0]!.outcome;
    }
  });

  it("forgets the state of an automation that is no longer declared", async () => {
    const f = fixture();
    f.states.states.set(`${repository}:gone`, { schema_version: 1, repository, automation_id: "gone", fires: [], discarded: [] });
    await f.evaluate();
    expect(f.states.states.has(`${repository}:gone`)).toBe(false);
  });

  it("fires for a failed base-branch CI run with escaped job names", async () => {
    const ci: ResolvedAutomation = { ...weekly, id: "weekly", trigger: { kind: "ci_failure", workflows: ["ci"] }, issue: { title_template: "ci {{trigger.workflow}}", body_template: "jobs: {{trigger.failed_jobs}}" } };
    const f = fixture({ automation: ci, ciRuns: [{ id: 9, name: "ci", conclusion: "failure", head_sha: "b".repeat(40) }] });
    f.states.states.set(`${repository}:weekly`, { schema_version: 1, repository, automation_id: "weekly", fires: [], discarded: [], last_ci_run_ids: { ci: 8 } });
    expect((await f.evaluate()).fire_ids).toEqual(["fire-1"]);
    expect(f.fires.records.get("fire-1")?.issue.body).toContain("jobs: unit tests, &#64;team &lt;b&gt;");
  });
});

describe("AutomationScheduler fire worker", () => {
  async function queued(f: ReturnType<typeof fixture>): Promise<string> {
    await f.evaluate();
    f.setNow("2026-11-30T11:00:00Z");
    return (await f.evaluate()).fire_ids[0]!;
  }

  it("opens the Issue when there is no preflight", async () => {
    const f = fixture();
    const fireId = await queued(f);
    await f.scheduler.advance(fireId);
    expect(f.fires.records.get(fireId)).toMatchObject({ state: "issue_created", issue_number: 41 });
    expect(f.issues.created).toHaveLength(1);
    expect(f.preflight.calls).toEqual([]);
  });

  it("opens the Issue after a preflight that exits 0, and cleans up", async () => {
    const f = fixture({ automation: { ...weekly, preflight: { commands: ["true"], timeout_seconds: 60 } } });
    const fireId = await queued(f);
    await f.scheduler.advance(fireId);
    expect(f.preflight.calls).toEqual([`prepare:${fireId}`, `run:${fireId}`, `cleanup:${fireId}`]);
    expect(f.fires.records.get(fireId)?.state).toBe("issue_created");
  });

  it.each([
    ["exits non-zero", { exit_code: 1, timed_out: false, output_tail: "not flaky" }],
    ["times out", { exit_code: 137, timed_out: true, output_tail: "" }],
    ["cannot start", new Error("docker: no such image")],
  ])("opens no Issue when the preflight %s, and records the discard", async (_name, outcome) => {
    const f = fixture({ automation: { ...weekly, preflight: { commands: ["false"], timeout_seconds: 60 } } });
    const fireId = await queued(f);
    f.preflight.outcome = outcome;
    await f.scheduler.advance(fireId);
    expect(f.issues.created).toEqual([]);
    expect(f.fires.records.get(fireId)?.state).toBe("skipped");
    expect(f.preflight.calls.at(-1)).toBe(`cleanup:${fireId}`);
    expect(f.state()?.discarded.at(-1)).toMatchObject({ reason: "preflight_failed", fire_id: fireId });
    expect(f.events.at(-1)).toMatchObject({ type: "automation_discarded", reason: "preflight_failed" });
  });

  it("stops without an Issue when a stop lands during the preflight", async () => {
    const f = fixture({ automation: { ...weekly, preflight: { commands: ["sleep 60"], timeout_seconds: 60 } } });
    const fireId = await queued(f);
    f.preflight.onRun = async () => f.setStop("Emergency stop: drill");
    f.preflight.outcome = { exit_code: 137, timed_out: false, output_tail: "" };
    await f.scheduler.advance(fireId);
    expect(f.fires.records.get(fireId)).toMatchObject({ state: "stopped", outcome: "Emergency stop: drill" });
    expect(f.issues.created).toEqual([]);
  });

  it("stops before opening the Issue when a stop is in force", async () => {
    const f = fixture();
    const fireId = await queued(f);
    f.setStop("Emergency stop: drill");
    await f.scheduler.advance(fireId);
    expect(f.fires.records.get(fireId)?.state).toBe("stopped");
    expect(f.issues.created).toEqual([]);
  });

  it("fails closed when a worker finds a fire its previous worker left in the preflight", async () => {
    const f = fixture({ automation: { ...weekly, preflight: { commands: ["true"], timeout_seconds: 60 } } });
    const fireId = await queued(f);
    await f.fires.save({ ...f.fires.records.get(fireId)!, state: "preflight" });
    await f.scheduler.advance(fireId);
    expect(f.preflight.calls).toEqual([`cleanup:${fireId}`]);
    expect(f.fires.records.get(fireId)?.state).toBe("failed");
    expect(f.issues.created).toEqual([]);
  });

  it("stop removes the fire's containers and ends it as stopped; a finished fire is left alone", async () => {
    const f = fixture();
    const fireId = await queued(f);
    await f.scheduler.stop(fireId, "Emergency stop: drill");
    expect(f.preflight.calls).toEqual([`cleanup:${fireId}`]);
    expect(f.fires.records.get(fireId)?.state).toBe("stopped");
    await f.scheduler.stop(fireId, "again");
    expect(f.fires.records.get(fireId)?.outcome).toBe("Emergency stop: drill");
  });
});
