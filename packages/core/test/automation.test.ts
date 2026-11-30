import { describe, expect, it } from "vitest";
import {
  boundJobNames,
  decideTrigger,
  escapeBodyValue,
  escapeTitleValue,
  initialAutomationState,
  RecordBudgetLedger,
  renderAutomationIssue,
  resolveRepositoryConfig,
  templateErrors,
  type AutomationState,
  type ResolvedAutomation,
  type RunRecord,
  type WorkflowRunSummary,
} from "../src/index.js";

const repository = "owner/repo";
const schedule: ResolvedAutomation = {
  id: "weekly",
  trigger: { kind: "schedule", cron: "0 1 * * 1" },
  issue: { title_template: "deps ({{trigger.slot}})", body_template: "update deps" },
  limits: { max_fires_per_hour: 1, max_concurrent: 1 },
};
const ci: ResolvedAutomation = {
  id: "flaky",
  trigger: { kind: "ci_failure", workflows: ["ci", "lint"] },
  issue: { title_template: "flaky: {{trigger.workflow}}", body_template: "run {{trigger.run_url}} jobs {{trigger.failed_jobs}}" },
  limits: { max_fires_per_hour: 1, max_concurrent: 1 },
};
const state = (extra: Partial<AutomationState> = {}): AutomationState => ({ schema_version: 1, repository, automation_id: "weekly", fires: [], discarded: [], ...extra });
const run = (id: number, name: string, conclusion: string | null): WorkflowRunSummary => ({ id, name, conclusion, head_sha: "a".repeat(40) });
const decide = (automation: ResolvedAutomation, current: AutomationState, now: string, ciRuns: WorkflowRunSummary[] = []) =>
  decideTrigger({ repository, automation, state: current, now: new Date(now), catchUpWindowMinutes: 60, ciRuns });

describe("schedule trigger", () => {
  it("does not fire for an automation seen for the first time: it records the latest slot", () => {
    expect(initialAutomationState({ repository, automation: schedule, now: new Date("2026-11-30T01:30:00Z"), ciRuns: [] }))
      .toMatchObject({ last_slot: "2026-11-30T01:00:00.000Z", fires: [] });
  });

  it("fires once for the newest slot after a stop, however many slots passed", () => {
    const decision = decide({ ...schedule, trigger: { kind: "schedule", cron: "*/10 * * * *" } }, state({ last_slot: "2026-11-30T00:00:00.000Z" }), "2026-11-30T00:55:00Z");
    expect(decision).toMatchObject({ kind: "fire", trigger_key: "schedule:2026-11-30T00:50:00.000Z", advanced: { last_slot: "2026-11-30T00:50:00.000Z" } });
    if (decision.kind !== "fire") throw new Error("expected a fire");
    expect(decision.waiting.last_slot).toBe("2026-11-30T00:00:00.000Z");
    expect(decide({ ...schedule, trigger: { kind: "schedule", cron: "*/10 * * * *" } }, decision.advanced, "2026-11-30T00:59:00Z").kind).toBe("none");
  });

  it("treats a slot older than the catch-up window as stale and advances past it", () => {
    expect(decide(schedule, state({ last_slot: "2026-11-23T01:00:00.000Z" }), "2026-11-30T02:00:01Z"))
      .toMatchObject({ kind: "stale", trigger_key: "schedule:2026-11-30T01:00:00.000Z", state: { last_slot: "2026-11-30T01:00:00.000Z" } });
    expect(decide(schedule, state({ last_slot: "2026-11-23T01:00:00.000Z" }), "2026-11-30T02:00:00Z").kind).toBe("fire");
  });
});

describe("ci_failure trigger", () => {
  it("records only the newest run per workflow the first time", () => {
    expect(initialAutomationState({ repository, automation: ci, now: new Date(), ciRuns: [run(5, "ci", "failure"), run(7, "ci", "success"), run(3, "other", "failure")] }))
      .toMatchObject({ last_ci_run_ids: { ci: 7 } });
  });

  it("fires when the newest completed run failed, and not again for the same run", () => {
    const current = state({ automation_id: "flaky", last_ci_run_ids: { ci: 7, lint: 1 } });
    const decision = decide(ci, current, "2026-11-30T00:00:00Z", [run(8, "ci", "failure"), run(2, "lint", "success")]);
    expect(decision).toMatchObject({
      kind: "fire",
      trigger_key: "ci:ci:8",
      trigger: { kind: "ci_failure", workflow: "ci", run_id: 8, run_url: "https://github.com/owner/repo/actions/runs/8", conclusion: "failure" },
      advanced: { last_ci_run_ids: { ci: 8, lint: 2 } },
      waiting: { last_ci_run_ids: { ci: 7, lint: 2 } },
    });
    if (decision.kind !== "fire") throw new Error("expected a fire");
    expect(decide(ci, decision.advanced, "2026-11-30T00:01:00Z", [run(8, "ci", "failure")]).kind).toBe("none");
  });

  it("does not fire when a newer run succeeded after the failure, or for a workflow not declared", () => {
    const current = state({ automation_id: "flaky", last_ci_run_ids: { ci: 7, lint: 1 } });
    expect(decide(ci, current, "2026-11-30T00:00:00Z", [run(8, "ci", "failure"), run(9, "ci", "success"), run(10, "deploy", "failure")]))
      .toEqual({ kind: "none", state: { ...current, last_ci_run_ids: { ci: 9, lint: 1 } } });
  });

  it("fires for timed_out, and ignores cancelled", () => {
    const current = state({ automation_id: "flaky", last_ci_run_ids: { ci: 7, lint: 1 } });
    expect(decide(ci, current, "2026-11-30T00:00:00Z", [run(8, "ci", "timed_out")]).kind).toBe("fire");
    expect(decide(ci, current, "2026-11-30T00:00:00Z", [run(8, "ci", "cancelled")]).kind).toBe("none");
  });

  it("does not trust the head sha's shape", () => {
    const current = state({ automation_id: "flaky", last_ci_run_ids: { ci: 7 } });
    expect(decide(ci, current, "2026-11-30T00:00:00Z", [{ id: 8, name: "ci", conclusion: "failure", head_sha: "<img>" }]))
      .toMatchObject({ trigger: { head_sha: "unknown" } });
  });
});

describe("templates", () => {
  it("accepts only {{trigger.<name>}} with the names the trigger fills", () => {
    expect(templateErrors("x {{trigger.slot}} {{ trigger.automation_id }}", "schedule", "/t")).toEqual([]);
    expect(templateErrors("{{trigger.workflow}}", "schedule", "/t")).toHaveLength(1);
    expect(templateErrors("{{env.HOME}}", "ci_failure", "/t")).toHaveLength(1);
    expect(templateErrors("{{trigger.slot", "schedule", "/t")).toEqual(["/t has an unbalanced {{ or }}"]);
  });

  it("escapes values: no mention, HTML, Markdown, or newline reaches the Issue", () => {
    expect(escapeBodyValue("@team <img src=x> [a](b) `c`\n# h")).toBe("&#64;team &lt;img src=x&gt; \\[a\\](b) \\`c\\` \\# h");
    expect(escapeBodyValue("x​z\u0007")).toBe("xz");
    expect(escapeTitleValue("ci <b>@team</b>\nnext")).toBe("ci _b__team_/b_ next");
  });

  it("renders the title and body from the templates and appends the trigger data", () => {
    const issue = renderAutomationIssue(ci, {
      kind: "ci_failure",
      automation_id: "flaky",
      workflow: "ci @x",
      run_id: 8,
      run_url: "https://github.com/owner/repo/actions/runs/8",
      head_sha: "a".repeat(40),
      conclusion: "failure",
      failed_jobs: ["test <script>", "lint"],
    });
    expect(issue.title).toBe("flaky: ci _x");
    expect(issue.body).toContain("run https://github.com/owner/repo/actions/runs/8 jobs test &lt;script&gt;, lint");
    expect(issue.body).toContain("- workflow: ci &#64;x");
    expect(issue.body).not.toContain("<script>");
  });

  it("bounds job names in count and length", () => {
    const names = boundJobNames(Array.from({ length: 12 }, (_value, index) => `${"j".repeat(150)}${index}`));
    expect(names).toHaveLength(10);
    expect(names.every((name) => name.length === 100)).toBe(true);
  });
});

describe("resolveRepositoryConfig automations", () => {
  const hostLimits = { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 2 };
  const resolve = (automations: unknown[], extra: Record<string, unknown> = {}) => resolveRepositoryConfig({
    hostLimits,
    hostMaxConcurrentRuns: 3,
    hostAutomationLimits: { max_fires_per_hour: 4, max_concurrent: 2 },
    snapshot: { default_branch: "main", file: { kind: "present", blob_sha: "b", text: JSON.stringify({ schema_version: 1, automations, ...extra }) } },
  });
  const valid = { id: "weekly", trigger: { schedule: { cron: "0 1 * * 1" } }, issue: { title_template: "t {{trigger.slot}}", body_template: "b" } };

  it("resolves defaults: one fire per hour, one at a time, a 120 s preflight", () => {
    expect(resolve([{ ...valid, preflight: { commands: ["sh check.sh"] } }])).toMatchObject({
      ok: true,
      automations: [{ id: "weekly", trigger: { kind: "schedule", cron: "0 1 * * 1" }, preflight: { commands: ["sh check.sh"], timeout_seconds: 120 }, limits: { max_fires_per_hour: 1, max_concurrent: 1 } }],
    });
  });

  it("rejects limits above the host's and a run budget above the repository's task budget", () => {
    const resolution = resolve([{ ...valid, limits: { max_fires_per_hour: 5, max_concurrent: 3, max_usd: 4 } }], { limits: { max_usd: 3 } });
    expect(resolution).toMatchObject({
      ok: false,
      errors: [
        "/automations/0/limits/max_fires_per_hour 5 exceeds the host limit 4",
        "/automations/0/limits/max_concurrent 3 exceeds the host limit 2",
        "/automations/0/limits/max_usd 4 exceeds max_usd 3",
      ],
    });
  });

  it("rejects a bad cron, an unknown template name, a duplicate id, and two triggers", () => {
    expect(resolve([{ ...valid, trigger: { schedule: { cron: "61 * * * *" } } }])).toMatchObject({ ok: false, errors: [expect.stringContaining("minute")] });
    expect(resolve([{ ...valid, issue: { title_template: "{{trigger.workflow}}", body_template: "b" } }])).toMatchObject({ ok: false });
    expect(resolve([valid, valid])).toMatchObject({ ok: false, errors: [expect.stringContaining("declared twice")] });
    expect(resolve([{ ...valid, trigger: { schedule: { cron: "0 1 * * 1" }, ci_failure: { workflows: ["ci"] } } }])).toMatchObject({ ok: false });
    expect(resolve([{ ...valid, id: "Bad_Id" }])).toMatchObject({ ok: false });
  });
});

describe("automation period caps", () => {
  const automationRun = (consumed: number): RunRecord => ({
    run_id: `r-${consumed}`,
    state: "succeeded",
    state_changed_at: "2026-11-30T00:00:00Z",
    started_at: "2026-11-30T00:00:00Z",
    attempt: 1,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "d",
    adapter_versions: {},
    consumed_usd: consumed,
    origin: { kind: "automation", automation_id: "weekly" },
    request: { task: { provider: "github", repository, issue_number: 1 } } as NonNullable<RunRecord["request"]>,
  });
  const humanRun: RunRecord = { ...automationRun(5), run_id: "human" };
  delete (humanRun as Partial<RunRecord>).origin;

  it("holds automation runs to the automation cap and counts only automation runs against it", async () => {
    const ledger = new RecordBudgetLedger({ global: {}, repository: () => ({}), automation: { daily_usd: 2 } }, [automationRun(1.6), humanRun]);
    const now = new Date("2026-11-30T12:00:00Z");
    expect(await ledger.check({ repository, origin: { kind: "automation", automation_id: "weekly" }, requested_usd: 1, now }))
      .toMatchObject({ allowed: false, reason: "budget_cap reached: automation daily" });
    expect(await ledger.check({ repository, origin: { kind: "issue" }, requested_usd: 1, now })).toEqual({ allowed: true, max_usd: 1 });
    expect(ledger.usages([], now)).toEqual([expect.objectContaining({ scope: "automation", spent_usd: 1.6 })]);
  });
});
