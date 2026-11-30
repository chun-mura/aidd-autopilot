import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RunEvent } from "@aidd-autopilot/contracts";
import type { RunRecord } from "@aidd-autopilot/core";
import type { ControllerConfig } from "../src/config.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { runCli } from "../src/main.js";
import { buildRunReport, parseReportArguments, renderRunReportMarkdown, type ReportRun } from "../src/run-report.js";

const NOW = new Date("2026-11-30T00:00:00.000Z");
const SINCE = new Date("2026-11-23T00:00:00.000Z");

function record(overrides: Partial<RunRecord> & Pick<RunRecord, "run_id" | "state">): RunRecord {
  return {
    state_changed_at: "2026-11-29T00:00:00.000Z",
    attempt: 1,
    workflow: { id: "aidd", version: "1.0.0" },
    runner_image_digest: `sha256:${"a".repeat(64)}`,
    adapter_versions: {},
    ...overrides,
  };
}

function task(repository: string, issueNumber: number): { request: NonNullable<RunRecord["request"]> } {
  return { request: { task: { provider: "github", repository, issue_number: issueNumber } } as unknown as NonNullable<RunRecord["request"]> };
}

function result(runId: string, status: "succeeded" | "needs_info" | "blocked" | "failed", artifacts: Record<string, string>): NonNullable<RunRecord["result"]> {
  return { schema_version: 1, run_id: runId, status, finished_at: "2026-11-29T00:00:00.000Z", artifacts };
}

function phaseEvents(runId: string, phases: Array<[phase: string, startedAt: string, completedAt?: string]>): RunEvent[] {
  const events: RunEvent[] = [];
  for (const [phase, startedAt, completedAt] of phases) {
    events.push({ schema_version: 1, run_id: runId, type: "phase_started", occurred_at: startedAt, phase });
    if (completedAt !== undefined) events.push({ schema_version: 1, run_id: runId, type: "phase_completed", occurred_at: completedAt, phase });
  }
  return events;
}

function build(runs: ReportRun[]) {
  return buildRunReport({ runs, since: SINCE, until: NOW });
}

describe("parseReportArguments", () => {
  it("accepts a duration in days or hours and defaults until to now and the format to markdown", () => {
    expect(parseReportArguments(["--since", "7d"], NOW)).toEqual({ since: SINCE, until: NOW, format: "markdown" });
    expect(parseReportArguments(["--since", "12h"], NOW)).toEqual({ since: new Date("2026-11-29T12:00:00.000Z"), until: NOW, format: "markdown" });
  });

  it("accepts ISO dates for since and until, and the json format", () => {
    expect(parseReportArguments(["--since", "2026-11-01", "--until", "2026-11-15T00:00:00Z", "--format", "json"], NOW)).toEqual({
      since: new Date("2026-11-01T00:00:00.000Z"),
      until: new Date("2026-11-15T00:00:00.000Z"),
      format: "json",
    });
  });

  it("rejects a missing since, an unknown flag or format, an unparsable date, and since not before until", () => {
    expect(parseReportArguments([], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "7d", "--verbose"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "7d", "--format", "csv"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "last week"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "2026-13-45"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "2026-11-30", "--until", "2026-11-01"], NOW)).toBeUndefined();
  });

  it("rejects out-of-range durations, impossible calendar dates with an offset, and repeated flags", () => {
    expect(parseReportArguments(["--since", "99999999999d"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "2026-02-30T00:00:00Z"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "2026-02-30T00:00:00+09:00"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "2026-11-01T25:00:00Z"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "7d", "--since", "1d"], NOW)).toBeUndefined();
    expect(parseReportArguments(["--since", "7d", "--format", "json", "--format", "markdown"], NOW)).toBeUndefined();
  });
});

describe("buildRunReport", () => {
  it("counts only runs whose last state change is inside [since, until)", () => {
    const report = build([
      { record: record({ run_id: "in", state: "succeeded" }) },
      { record: record({ run_id: "before", state: "succeeded", state_changed_at: "2026-11-01T00:00:00.000Z" }) },
      { record: record({ run_id: "at-until", state: "succeeded", state_changed_at: NOW.toISOString() }) },
    ]);
    expect(report.runs.total).toBe(1);
    expect(report.runs.by_state.succeeded).toBe(1);
    expect(report.runs.by_state.blocked).toBe(0);
  });

  it("groups blocked and failed runs by failure code, with controller-side blocks under their own code", () => {
    const report = build([
      { record: record({ run_id: "a", state: "blocked", result: result("a", "blocked", { failure_code: "verification_failed" }) }) },
      { record: record({ run_id: "b", state: "blocked", result: result("b", "blocked", { failure_code: "verification_failed" }) }) },
      { record: record({ run_id: "c", state: "blocked", block_reason: "Runner artifact authentication failed: x" }) },
      { record: record({ run_id: "d", state: "failed", result: result("d", "failed", { failure_code: "model_rate_limit_failed" }) }) },
    ]);
    expect(report.outcomes.blocked_by_code).toEqual({ verification_failed: 2, controller_blocked: 1 });
    expect(report.outcomes.failed_by_code).toEqual({ model_rate_limit_failed: 1 });
  });

  it("sums consumed_usd in total and per repository", () => {
    const report = build([
      { record: record({ run_id: "a", state: "succeeded", consumed_usd: 1.25, ...task("o/one", 1) }) },
      { record: record({ run_id: "b", state: "blocked", consumed_usd: 0.75, ...task("o/one", 2) }) },
      { record: record({ run_id: "c", state: "succeeded", consumed_usd: 2, ...task("o/two", 3) }) },
      { record: record({ run_id: "d", state: "queued", ...task("o/two", 4) }) },
    ]);
    expect(report.cost.total_usd).toBeCloseTo(4);
    expect(report.cost.by_repository).toEqual({
      "o/one": { runs: 2, usd: 2 },
      "o/two": { runs: 2, usd: 2 },
    });
  });

  it("counts harness verification runs as verify attempts, so verification_failed never exceeds the verified runs", () => {
    const run = (attempt: number, exitCode: number) => ({ attempt, commands: [{ command: "npm test", exit_code: exitCode, timed_out: false, duration_ms: 1 }] });
    const report = build([
      { record: record({ run_id: "a", state: "succeeded", result: result("a", "succeeded", { harness_verification: JSON.stringify({ runs: [run(1, 1), run(2, 0)] }) }) }) },
      { record: record({ run_id: "b", state: "blocked", result: result("b", "blocked", {
        harness_verification: JSON.stringify({ runs: [run(1, 1), run(2, 1), run(3, 1)] }),
        failure_code: "verification_failed",
      }) }) },
      { record: record({ run_id: "c", state: "succeeded", result: result("c", "succeeded", { harness_verification: "not json" }) }) },
    ]);
    expect(report.verification).toEqual({ runs: 2, attempts: { "2": 1, "3": 1 }, failed: 1 });
  });

  it("counts verify attempts, needs-info rounds, and review dispositions from the verified result", () => {
    const review = JSON.stringify([
      { finding_id: "F1", status: "fixed", evidence: ["e"] },
      { finding_id: "F2", status: "fixed", evidence: ["e"] },
      { finding_id: "F3", status: "deferred", rationale: "r" },
      { finding_id: "F4", status: "rejected", rationale: "r" },
    ]);
    const report = build([
      { record: record({ run_id: "a", state: "succeeded", result: result("a", "succeeded", { "verify-1": "{}", "verify-2": "{}", review }) }) },
      { record: record({ run_id: "b", state: "blocked", result: result("b", "blocked", { "verify-1": "{}", "verify-2": "{}", "verify-3": "{}", failure_code: "verification_failed" }) }) },
      { record: record({ run_id: "c", state: "needs_info", ...task("o/one", 7) }) },
      { record: record({ run_id: "d", state: "needs_info", ...task("o/one", 7) }) },
      { record: record({ run_id: "e", state: "needs_info", ...task("o/one", 8) }) },
    ]);
    expect(report.verification).toEqual({ runs: 2, attempts: { "2": 1, "3": 1 }, failed: 1 });
    expect(report.needs_info).toEqual({ runs: 3, issues: 2 });
    expect(report.review).toEqual({ runs: 1, findings: 4, fixed: 2, deferred: 1, rejected: 1, ratios: { fixed: 0.5, deferred: 0.25, rejected: 0.25 } });
  });

  it("reports retries as executions beyond the first", () => {
    const report = build([
      { record: record({ run_id: "a", state: "succeeded", execution_ids: ["a", "a2", "a3"] }) },
      { record: record({ run_id: "b", state: "succeeded", execution_ids: ["b"] }) },
    ]);
    expect(report.retries).toEqual({ retried_runs: 1, extra_executions: 2 });
  });

  it("measures phase durations from paired start and completion events, grouping numbered phases", () => {
    const report = build([
      {
        record: record({ run_id: "a", state: "succeeded" }),
        events: phaseEvents("a", [
          ["triage", "2026-11-29T00:00:00.000Z", "2026-11-29T00:01:00.000Z"],
          ["verify-1", "2026-11-29T00:02:00.000Z", "2026-11-29T00:04:00.000Z"],
          ["verify-2", "2026-11-29T00:05:00.000Z", "2026-11-29T00:09:00.000Z"],
        ]),
      },
      {
        record: record({ run_id: "b", state: "blocked" }),
        events: phaseEvents("b", [["triage", "2026-11-29T00:00:00.000Z"]]),
      },
      { record: record({ run_id: "c", state: "blocked" }), eventsUnavailable: true },
    ]);
    expect(report.phases.triage).toEqual({ started: 2, completed: 1, incomplete: 1, total_ms: 60_000, mean_ms: 60_000, max_ms: 60_000 });
    expect(report.phases.verify).toEqual({ started: 2, completed: 2, incomplete: 0, total_ms: 360_000, mean_ms: 180_000, max_ms: 240_000 });
    expect(report.events).toEqual({ runs_read: 2, runs_unavailable: 1 });
  });

  it("totals egress_denied_count when records carry it, and says so when none do", () => {
    const withField = build([
      { record: { ...record({ run_id: "a", state: "succeeded" }), egress_denied_count: 3 } as RunRecord },
      { record: { ...record({ run_id: "b", state: "succeeded" }), egress_denied_count: 0 } as RunRecord },
      { record: record({ run_id: "c", state: "succeeded" }) },
    ]);
    expect(withField.egress).toEqual({ runs_recorded: 2, denied_total: 3, runs_with_denials: 1 });
    expect(build([{ record: record({ run_id: "a", state: "succeeded" }) }]).egress).toEqual({ runs_recorded: 0, denied_total: 0, runs_with_denials: 0 });
  });

  it("replaces values that are not plain codes, repository names, or run ids", () => {
    const report = build([{
      record: record({
        run_id: "bad id with spaces",
        state: "blocked",
        ...task("not a repo name", 1),
        result: result("x", "blocked", { failure_code: "Free text: something went wrong" }),
      }),
      events: phaseEvents("x", [["Some Phase!", "2026-11-29T00:00:00.000Z", "2026-11-29T00:01:00.000Z"]]),
    }]);
    expect(report.outcomes.blocked_by_code).toEqual({ invalid_code: 1 });
    expect(Object.keys(report.cost.by_repository)).toEqual(["(invalid)"]);
    expect(Object.keys(report.phases)).toEqual(["invalid_phase"]);
    expect(report.attention[0]!.run_id).toBe("(invalid)");
  });

  it("lists blocked and failed runs for drill-down with only ids, codes, and numbers", () => {
    const report = build([
      { record: record({ run_id: "a", state: "blocked", consumed_usd: 0.5, ...task("o/one", 3), result: result("a", "blocked", { failure_code: "design_rejected" }) }) },
      { record: record({ run_id: "b", state: "succeeded", ...task("o/one", 4) }) },
    ]);
    expect(report.attention).toEqual([{ run_id: "a", repository: "o/one", issue_number: 3, state: "blocked", failure_code: "design_rejected", consumed_usd: 0.5 }]);
  });
});

describe("renderRunReportMarkdown", () => {
  it("renders the window, state counts, cost, and breakdowns", () => {
    const report = build([
      { record: record({ run_id: "a", state: "blocked", consumed_usd: 0.5, ...task("o/one", 3), result: result("a", "blocked", { failure_code: "design_rejected" }) }) },
      { record: record({ run_id: "b", state: "succeeded", consumed_usd: 1, ...task("o/one", 4) }) },
    ]);
    const text = renderRunReportMarkdown(report);
    expect(text).toContain("# run レポート");
    expect(text).toContain("2026-11-23T00:00:00.000Z");
    expect(text).toContain("| blocked | 1 |");
    expect(text).toContain("| design_rejected | 1 |");
    expect(text).toContain("| o/one | 2 | $1.50 |");
    expect(text).toContain("phase ごとの費用は記録されていません");
  });
});

// The report is meant to be pasted into aidd eval or an Issue, so nothing written by a person or a model may leak into it.
describe("controller report command", () => {
  const SENTINELS = {
    issueTitle: "SENTINEL_ISSUE_TITLE",
    issueBody: "SENTINEL_ISSUE_BODY",
    comment: "SENTINEL_COMMENT_BODY",
    commentAuthor: "SENTINEL_COMMENT_AUTHOR",
    prTitle: "SENTINEL_PR_TITLE",
    prBody: "SENTINEL_PR_BODY",
    rationale: "SENTINEL_RATIONALE",
    evidence: "SENTINEL_EVIDENCE",
    triageSummary: "SENTINEL_TRIAGE_SUMMARY",
    question: "SENTINEL_QUESTION",
    validation: "SENTINEL_VALIDATION_SUMMARY",
    code: "SENTINEL_CODE_DIFF",
    message: "SENTINEL_RUNNER_MESSAGE",
    blockReason: "SENTINEL_BLOCK_REASON",
    notice: "SENTINEL_PENDING_NOTICE",
    notificationError: "SENTINEL_NOTIFICATION_ERROR",
    approver: "SENTINEL_APPROVER",
    branch: "SENTINEL_BRANCH",
    pullRequestUrl: "SENTINEL_PR_URL",
    eventDetail: "SENTINEL_EVENT_DETAIL",
    token: "ghp_SENTINELTOKEN",
  };
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  function captured(): { stream: Writable; text: () => string } {
    let contents = "";
    return { stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }), text: () => contents };
  }

  async function run(root: string, arguments_: string[]) {
    const stdout = captured();
    const stderr = captured();
    const config = {
      dataDirectory: root,
      containerRuntime: process.execPath,
      maxArtifactBytes: 64 * 1024 * 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      maxArtifactFiles: 2000,
    } as unknown as ControllerConfig;
    const exitCode = await runCli(arguments_, {
      load: async () => config,
      compose: () => ({ controller: {} as never, repositoryConfigs: fixedRepositoryConfigs(["o/repo"]), pullRequestPolicy: {} as never, stateDirectory: join(root, "production", "runs") }),
      stdout: stdout.stream,
      stderr: stderr.stream,
      now: () => NOW,
    });
    return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
  }

  /** Writes a finalized artifact directory the way the runner commits it: events (unless undefined), optional files, manifest, result. */
  async function writeArtifacts(
    directory: string,
    runId: string,
    events: unknown[] | undefined,
    artifacts: Record<string, string>,
    files: Record<string, Buffer> = {},
  ): Promise<void> {
    await mkdir(directory, { recursive: true });
    const entries: Record<string, string> = {};
    if (events !== undefined) {
      const eventText = events.map((event) => `${JSON.stringify(event)}\n`).join("");
      await writeFile(join(directory, "events.ndjson"), eventText);
      entries["events.ndjson"] = createHash("sha256").update(eventText).digest("hex");
    }
    for (const [name, bytes] of Object.entries(files)) {
      await writeFile(join(directory, name), bytes);
      entries[name] = createHash("sha256").update(bytes).digest("hex");
    }
    const manifest = `${JSON.stringify({ schema_version: 1, artifacts: entries })}\n`;
    const sha256 = createHash("sha256").update(manifest).digest("hex");
    await writeFile(join(directory, `manifest.${sha256}.json`), manifest);
    await writeFile(join(directory, "result.json"), `${JSON.stringify({
      schema_version: 1, run_id: runId, status: "blocked", finished_at: "2026-11-29T00:10:00.000Z", artifacts, manifest: { file: `manifest.${sha256}.json`, sha256 },
    })}\n`);
  }

  async function seed(): Promise<string> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "aidd-report-")));
    temporaryDirectories.push(root);
    const runs = join(root, "production", "runs");
    await mkdir(runs, { recursive: true });
    const review = JSON.stringify([
      { finding_id: "F1", status: "fixed", evidence: [SENTINELS.evidence] },
      { finding_id: "F2", status: "deferred", rationale: SENTINELS.rationale },
    ]);
    const artifacts = {
      triage: JSON.stringify({ summary: SENTINELS.triageSummary, design_reason: SENTINELS.triageSummary }),
      questions: JSON.stringify([SENTINELS.question]),
      implementation: JSON.stringify({ summary: SENTINELS.code }),
      "verify-1": JSON.stringify({ status: "fail", details: SENTINELS.validation, checks: [SENTINELS.code] }),
      validation_summary: SENTINELS.validation,
      review,
      pr_title: SENTINELS.prTitle,
      pr_body: SENTINELS.prBody,
      branch: SENTINELS.branch,
      message: SENTINELS.message,
      failure_code: "verification_failed",
      total_cost: "0.4",
    };
    const events = [
      { schema_version: 1, run_id: "run-1", type: "phase_started", occurred_at: "2026-11-29T00:00:00.000Z", phase: "triage" },
      { schema_version: 1, run_id: "run-1", type: "phase_completed", occurred_at: "2026-11-29T00:01:00.000Z", phase: "triage" },
      { schema_version: 1, run_id: "run-1", type: "external_failure", occurred_at: "2026-11-29T00:02:00.000Z", phase: "workflow", details: { failure_code: SENTINELS.eventDetail, note: SENTINELS.token } },
    ];
    await writeArtifacts(join(root, "production", "artifacts", "run-1"), "run-1", events, artifacts);
    const base = {
      attempt: 1,
      workflow: { id: "aidd", version: "1" },
      runner_image_digest: `sha256:${"a".repeat(64)}`,
      adapter_versions: {},
      model_data_policy: { classification: "internal", approved_by: SENTINELS.approver, approved_on: "2026-11-01" },
      pull_request_url: SENTINELS.pullRequestUrl,
    };
    const request = {
      schema_version: 1,
      run_id: "run-1",
      task: { provider: "github", repository: "o/repo", issue_number: 12 },
      issue_context: { title: SENTINELS.issueTitle, body: SENTINELS.issueBody, comments: [{ author: SENTINELS.commentAuthor, body: SENTINELS.comment }] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 3, max_wall_clock_seconds: 3600, max_attempts: 2 },
      workspace: { branch: SENTINELS.branch, artifact_dir: join(root, "production", "artifacts", "run-1") },
    };
    await writeFile(join(runs, "run-1.json"), JSON.stringify({
      ...base,
      run_id: "run-1",
      state: "blocked",
      state_changed_at: "2026-11-29T00:10:00.000Z",
      request,
      execution_ids: ["run-1"],
      consumed_usd: 0.4,
      result: { schema_version: 1, run_id: "run-1", status: "blocked", finished_at: "2026-11-29T00:10:00.000Z", artifacts },
      block_reason: SENTINELS.blockReason,
      notification_error: SENTINELS.notificationError,
    }));
    await writeFile(join(runs, "run-2.json"), JSON.stringify({
      ...base,
      run_id: "run-2",
      state: "blocked",
      state_changed_at: "2026-11-29T00:20:00.000Z",
      request: { ...request, run_id: "run-2" },
      pending_notice: { kind: "blocked", message: SENTINELS.notice },
      result: { schema_version: 1, run_id: "run-2", status: "blocked", finished_at: "2026-11-29T00:20:00.000Z", artifacts: { failure_code: SENTINELS.code, pr_body: SENTINELS.prBody } },
    }));
    return root;
  }

  for (const format of ["markdown", "json"] as const) {
    it(`never prints issue, comment, PR, rationale, code, or secret text in ${format}`, async () => {
      const root = await seed();

      const output = await run(root, ["report", "--since", "7d", "--format", format]);

      expect(output.exitCode).toBe(0);
      expect(output.stdout).toContain(format === "json" ? "\"verification_failed\":1" : "| verification_failed | 1 |");
      for (const sentinel of Object.values(SENTINELS)) {
        expect(output.stdout).not.toContain(sentinel);
        expect(output.stderr).not.toContain(sentinel);
      }
      expect(output.stdout).not.toContain("SENTINEL");
    });
  }

  it("reads phase durations from the verified events and outputs JSON that parses", async () => {
    const root = await seed();

    const output = await run(root, ["report", "--since", "7d", "--format", "json"]);
    const report = JSON.parse(output.stdout) as ReturnType<typeof buildRunReport>;

    expect(report.runs.total).toBe(2);
    expect(report.phases.triage).toMatchObject({ started: 1, completed: 1, total_ms: 60_000 });
    expect(report.events).toEqual({ runs_read: 1, runs_unavailable: 1 });
    expect(report.outcomes.blocked_by_code).toEqual({ verification_failed: 1, invalid_code: 1 });
  });

  it("verifies a bundle larger than the core default with the configured ingest limits", async () => {
    const root = await seed();
    const bundle = Buffer.alloc(17 * 1024 * 1024, 1);
    const events = [
      { schema_version: 1, run_id: "run-big", type: "phase_started", occurred_at: "2026-11-29T01:00:00.000Z", phase: "implement" },
      { schema_version: 1, run_id: "run-big", type: "phase_completed", occurred_at: "2026-11-29T01:02:00.000Z", phase: "implement" },
    ];
    await writeArtifacts(join(root, "production", "artifacts", "run-big"), "run-big", events, { failure_code: "verification_failed" }, { "branch.bundle": bundle });
    await writeFile(join(root, "production", "runs", "run-big.json"), JSON.stringify({
      run_id: "run-big", state: "succeeded", state_changed_at: "2026-11-29T01:10:00.000Z", attempt: 1,
      workflow: { id: "aidd", version: "1" }, runner_image_digest: "sha256:x", adapter_versions: {}, execution_ids: ["run-big"],
    }));

    const report = JSON.parse((await run(root, ["report", "--since", "7d", "--format", "json"])).stdout) as ReturnType<typeof buildRunReport>;

    expect(report.phases.implement).toMatchObject({ completed: 1, total_ms: 120_000 });
    expect(report.events).toEqual({ runs_read: 2, runs_unavailable: 1 });
  });

  it("skips an execution whose manifest has no events and still reads the retried run", async () => {
    const root = await seed();
    await writeArtifacts(join(root, "production", "artifacts", "run-r1"), "run-r1", undefined, { failure_code: "model_rate_limit_failed" });
    await writeArtifacts(join(root, "production", "artifacts", "run-r2"), "run-r2", [
      { schema_version: 1, run_id: "run-r2", type: "phase_started", occurred_at: "2026-11-29T02:00:00.000Z", phase: "review" },
      { schema_version: 1, run_id: "run-r2", type: "phase_completed", occurred_at: "2026-11-29T02:00:30.000Z", phase: "review" },
    ], {});
    await writeFile(join(root, "production", "runs", "run-r1.json"), JSON.stringify({
      run_id: "run-r1", state: "succeeded", state_changed_at: "2026-11-29T02:10:00.000Z", attempt: 2,
      workflow: { id: "aidd", version: "1" }, runner_image_digest: "sha256:x", adapter_versions: {}, execution_ids: ["run-r1", "run-r2"],
    }));

    const report = JSON.parse((await run(root, ["report", "--since", "7d", "--format", "json"])).stdout) as ReturnType<typeof buildRunReport>;

    expect(report.phases.review).toMatchObject({ completed: 1, total_ms: 30_000 });
    expect(report.retries).toEqual({ retried_runs: 1, extra_executions: 1 });
    expect(report.events).toEqual({ runs_read: 2, runs_unavailable: 1 });
  });

  it("does not quarantine or change records it cannot read", async () => {
    const root = await seed();
    await writeFile(join(root, "production", "runs", "torn.json"), "{\"run_id\":");

    const output = await run(root, ["report", "--since", "7d"]);

    expect(output.exitCode).toBe(0);
    expect(output.stderr).toContain("torn");
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(root, "production", "runs"))).toContain("torn.json");
  });

  it("prints usage for invalid arguments", async () => {
    const root = await seed();
    const output = await run(root, ["report", "--since", "soon"]);
    expect(output.exitCode).toBe(2);
    expect(output.stderr).toContain("report --since");
  });
});
