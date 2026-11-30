import { describe, expect, it } from "vitest";
import {
  ciFinding,
  ciSignature,
  ciStateOf,
  decideFollowUp,
  defaultFollowUpPolicy,
  haltMessage,
  MAX_FOLLOW_UP_FINDING_BODY,
  redactSecrets,
  type CiFailure,
  type CiRun,
  parseFollowUpDispositions,
  reconcileLedger,
  renderDisposition,
  type FollowUpLedger,
  type PullRequestSnapshot,
  type RunRecord,
} from "../src/index.js";

// The pure parts of follow-up runs: what a polled pull request needs, how the ledger follows the RunRecords,
// and what the controller accepts from a follow-up result.

const policy = defaultFollowUpPolicy(5);
const HEAD = "a".repeat(40);

function ledger(extra: Partial<FollowUpLedger> = {}): FollowUpLedger {
  return {
    schema_version: 1,
    repository: "owner/repo",
    number: 12,
    url: "https://github.com/owner/repo/pull/12",
    branch: "aidd/owner-repo-issue-7-run-1",
    origin_run_id: "run-1",
    issue_number: 7,
    created_at: "2026-11-30T00:00:00.000Z",
    runs: [],
    notified: [],
    consecutive_failures: { run: 0 },
    ...extra,
  };
}

function pullRequest(extra: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    number: 12,
    url: "https://github.com/owner/repo/pull/12",
    state: "open",
    merged: false,
    head: { ref: "aidd/owner-repo-issue-7-run-1", sha: HEAD, repository: "owner/repo" },
    base: { ref: "main", sha: "b".repeat(40) },
    mergeable_state: "clean",
    ...extra,
  };
}

function decide(input: { ledger?: FollowUpLedger; pullRequest?: PullRequestSnapshot; reviews?: number[]; committed?: number }) {
  return decideFollowUp({
    ledger: input.ledger ?? ledger(),
    pullRequest: input.pullRequest ?? pullRequest(),
    reviews: (input.reviews ?? [101]).map((id) => ({ id, author: "maintainer" })),
    policy,
    committedUsd: input.committed ?? 0,
    taskMaxUsd: 5,
  });
}

function followUpRecord(runId: string, state: RunRecord["state"], extra: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: runId,
    kind: "follow_up",
    follow_up: {
      pull_request: { number: 12, url: "https://github.com/owner/repo/pull/12" },
      origin_run_id: "run-1",
      head_sha: HEAD,
      trigger: { event_ids: [`review:${runId}`], review_ids: [1] },
    },
    state,
    state_changed_at: "2026-11-30T01:00:00.000Z",
    started_at: `2026-11-30T01:00:0${runId.slice(-1)}.000Z`,
    attempt: 0,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:runner",
    adapter_versions: {},
    request: {
      schema_version: 1,
      run_id: runId,
      kind: "follow_up",
      task: { provider: "github", repository: "owner/repo", issue_number: 7 },
      issue_context: { title: "t", body: "b", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 2, max_wall_clock_seconds: 600, max_attempts: 1 },
      workspace: { branch: "aidd/owner-repo-issue-7-run-1", artifact_dir: `/artifacts/${runId}` },
      follow_up: { pull_request: { number: 12, url: "https://github.com/owner/repo/pull/12" }, head_sha: HEAD, findings: [] },
    },
    task_limits: { max_usd: 2, max_wall_clock_seconds: 600, max_attempts: 1 },
    consumed_usd: 1.5,
    ...extra,
  };
}

describe("decideFollowUp", () => {
  it("dispatches a trusted changes-requested review it has not processed", () => {
    expect(decide({})).toEqual({ kind: "dispatch", event_ids: ["review:101"], review_ids: [101], max_usd: 5 });
  });

  it("puts every new review into one run", () => {
    expect(decide({ reviews: [103, 101] })).toMatchObject({ kind: "dispatch", event_ids: ["review:101", "review:103"] });
  });

  it("does not dispatch an event a non-superseded run already took", () => {
    expect(decide({ ledger: ledger({ runs: [{ run_id: "run-2", event_ids: ["review:101"], outcome: "succeeded" }] }) })).toEqual({ kind: "idle" });
  });

  it("dispatches again an event whose run was superseded", () => {
    expect(decide({ ledger: ledger({ runs: [{ run_id: "run-2", event_ids: ["review:101"], outcome: "superseded" }] }) }))
      .toMatchObject({ kind: "dispatch", event_ids: ["review:101"] });
  });

  it("is idle without a review, and when the repository turned review follow-ups off", () => {
    expect(decide({ reviews: [] })).toEqual({ kind: "idle" });
    expect(decideFollowUp({
      ledger: ledger(), pullRequest: pullRequest(), reviews: [{ id: 101, author: "m" }],
      policy: { ...policy, review: false }, committedUsd: 0, taskMaxUsd: 5,
    })).toEqual({ kind: "idle" });
  });

  it("closes the ledger of a closed or merged pull request", () => {
    expect(decide({ pullRequest: pullRequest({ state: "closed" }) })).toEqual({ kind: "close" });
    expect(decide({ pullRequest: pullRequest({ merged: true, state: "closed" }) })).toEqual({ kind: "close" });
  });

  it("halts when the head is no longer the autopilot branch of the same repository", () => {
    expect(decide({ pullRequest: pullRequest({ head: { ref: "feature", sha: HEAD, repository: "owner/repo" } }) }))
      .toEqual({ kind: "halt", reason: "head_mismatch" });
    expect(decide({ pullRequest: pullRequest({ head: { ref: "aidd/owner-repo-issue-7-run-1", sha: HEAD, repository: "fork/repo" } }) }))
      .toEqual({ kind: "halt", reason: "head_mismatch" });
    expect(decide({ pullRequest: pullRequest({ head: { ref: "aidd/owner-repo-issue-7-run-1", sha: HEAD, repository: null } }) }))
      .toEqual({ kind: "halt", reason: "head_mismatch" });
  });

  it("waits while GitHub computes mergeability, and reports a conflict per head and base", () => {
    expect(decide({ pullRequest: pullRequest({ mergeable_state: "unknown" }) })).toEqual({ kind: "wait" });
    expect(decide({ pullRequest: pullRequest({ mergeable_state: "dirty" }) }))
      .toEqual({ kind: "conflict", key: `follow-up-conflict:owner/repo#12:${HEAD}:${"b".repeat(40)}` });
  });

  it("halts at the run cap, not counting superseded runs", () => {
    const runs = ["run-2", "run-3", "run-4"].map((runId) => ({ run_id: runId, event_ids: [], outcome: "succeeded" as const }));
    expect(decide({ ledger: ledger({ runs }) })).toEqual({ kind: "halt", reason: "max_runs" });
    expect(decide({ ledger: ledger({ runs: [...runs.slice(0, 2), { run_id: "run-5", event_ids: [], outcome: "superseded" }] }) }))
      .toMatchObject({ kind: "dispatch" });
  });

  it("halts when the budget is used up, and gives a run only what is left", () => {
    expect(decide({ committed: 5 })).toEqual({ kind: "halt", reason: "budget" });
    expect(decide({ committed: 3.5 })).toMatchObject({ kind: "dispatch", max_usd: 1.5 });
  });

  it("halts after the consecutive failure limit", () => {
    expect(decide({ ledger: ledger({ consecutive_failures: { run: 2 } }) })).toEqual({ kind: "halt", reason: "consecutive_failures" });
  });
});

describe("reconcileLedger", () => {
  it("adds a follow-up record the ledger missed, with its events, before it is terminal", () => {
    const reconciled = reconcileLedger(ledger(), [followUpRecord("run-2", "queued")]);
    expect(reconciled.runs).toEqual([{ run_id: "run-2", event_ids: ["review:run-2"] }]);
  });

  it("accounts a terminal run once: spend, and the failure count", () => {
    const failed = reconcileLedger(ledger(), [followUpRecord("run-2", "blocked")]);
    expect(failed.runs[0]).toMatchObject({ outcome: "failed", consumed_usd: 1.5 });
    expect(failed.consecutive_failures.run).toBe(1);
    expect(reconcileLedger(failed, [followUpRecord("run-2", "blocked")])).toBe(failed);
  });

  it("resets the failure count on a success, in dispatch order", () => {
    const reconciled = reconcileLedger(ledger({ consecutive_failures: { run: 1 } }), [
      followUpRecord("run-3", "failed"),
      followUpRecord("run-2", "succeeded"),
    ]);
    expect(reconciled.runs.map((run) => run.run_id)).toEqual(["run-2", "run-3"]);
    expect(reconciled.consecutive_failures.run).toBe(1);
  });

  it("gives a superseded run's events back and does not count it as a failure", () => {
    const superseded = followUpRecord("run-2", "blocked", {
      follow_up: { ...followUpRecord("run-2", "blocked").follow_up!, superseded: true },
      consumed_usd: 0,
    });
    const reconciled = reconcileLedger(ledger(), [superseded]);
    expect(reconciled.runs[0]).toMatchObject({ outcome: "superseded" });
    expect(reconciled.consecutive_failures.run).toBe(0);
    expect(decide({ ledger: reconciled, reviews: [] })).toEqual({ kind: "idle" });
  });

  it("does not account a run whose blocked notice is still pending", () => {
    const pending = followUpRecord("run-2", "blocked", { pending_notice: { kind: "blocked", message: "x" } });
    expect(reconcileLedger(ledger(), [pending]).runs[0]!.outcome).toBeUndefined();
  });

  it("keeps processed events after the RunRecords are pruned", () => {
    const accounted = reconcileLedger(ledger(), [followUpRecord("run-2", "succeeded")]);
    expect(reconcileLedger(accounted, [])).toBe(accounted);
    expect(decide({ ledger: accounted, reviews: [] })).toEqual({ kind: "idle" });
  });

  it("ignores other pull requests' and Issue runs' records", () => {
    const other = followUpRecord("run-9", "queued", {
      follow_up: { ...followUpRecord("run-9", "queued").follow_up!, pull_request: { number: 13, url: "u" } },
    });
    const { kind: _kind, follow_up: _followUp, ...issueRun } = followUpRecord("run-8", "queued");
    expect(reconcileLedger(ledger(), [other, issueRun as RunRecord]).runs).toEqual([]);
  });
});

describe("parseFollowUpDispositions", () => {
  const findings = [
    { id: "review-1", kind: "review" as const, body: "b" },
    { id: "comment-2", kind: "review_comment" as const, body: "c" },
  ];
  const fixed = { finding_id: "review-1", status: "fixed", evidence: ["c".repeat(40)] };
  const rejected = { finding_id: "comment-2", status: "rejected", rationale: "not a bug" };

  it("accepts exactly one disposition per finding", () => {
    expect(parseFollowUpDispositions(JSON.stringify([fixed, rejected]), findings, false)).toEqual([fixed, rejected]);
  });

  it("refuses a missing, extra, or duplicated finding", () => {
    expect(() => parseFollowUpDispositions(JSON.stringify([fixed]), findings, false)).toThrow(/match the findings/);
    expect(() => parseFollowUpDispositions(JSON.stringify([fixed, rejected, { ...rejected, finding_id: "x" }]), findings, false)).toThrow();
    expect(() => parseFollowUpDispositions(JSON.stringify([fixed, fixed]), findings, false)).toThrow();
  });

  it("requires full commit ids for a fixed finding and a rationale for the others", () => {
    expect(() => parseFollowUpDispositions(JSON.stringify([{ ...fixed, evidence: ["npm test"] }, rejected]), findings, false)).toThrow(/commit ids/);
    expect(() => parseFollowUpDispositions(JSON.stringify([fixed, { ...rejected, rationale: " " }]), findings, false)).toThrow(/rationale/);
  });

  it("refuses a fixed finding in a no_changes result", () => {
    expect(() => parseFollowUpDispositions(JSON.stringify([fixed, rejected]), findings, true)).toThrow(/no_changes/);
  });
});

describe("renderDisposition", () => {
  it("fences the rationale so it cannot mention, link, or close the fence, and bounds it", () => {
    const text = renderDisposition({ finding_id: "f", status: "rejected", rationale: `@someone ${"x".repeat(2000)} \`\`\`` });
    expect(text.startsWith("**rejected**\n\n```text\n@someone")).toBe(true);
    expect(text.endsWith("…\n```")).toBe(true);
    expect(text.length).toBeLessThan(1100);
  });

  it("names the fixing commits", () => {
    expect(renderDisposition({ finding_id: "f", status: "fixed", evidence: ["d".repeat(40)] })).toBe(`**fixed**: \`${"d".repeat(12)}\``);
  });
});

describe("CI failures", () => {
  const NOW = new Date("2026-11-30T12:00:00.000Z");
  const BRANCH = "aidd/owner-repo-issue-7-run-1";
  const settled = "2026-11-30T11:50:00.000Z";
  const run = (id: number, extra: Partial<CiRun> = {}): CiRun => ({
    id, name: "ci", head_sha: HEAD, head_branch: BRANCH, status: "completed", conclusion: "failure", created_at: settled, ...extra,
  });
  const state = (runs: CiRun[]) => ciStateOf(runs, { branch: BRANCH, head_sha: HEAD, now: NOW });
  const failure = (extra: Partial<CiFailure> = {}): CiFailure => ({ head_sha: HEAD, run_ids: [9], signature: "sig-a", ...extra });
  const decideCi = (input: { ledger?: FollowUpLedger; ci?: CiFailure; reviews?: number[]; ciEnabled?: boolean }) => decideFollowUp({
    ledger: input.ledger ?? ledger(),
    pullRequest: pullRequest(),
    reviews: (input.reviews ?? []).map((id) => ({ id, author: "maintainer" })),
    policy: { ...policy, ci: input.ciEnabled ?? true },
    committedUsd: 0,
    taskMaxUsd: 5,
    ...(input.ci === undefined ? {} : { ci: input.ci }),
  });

  it("is failed only when every run of the head completed and one failed or timed out", () => {
    expect(state([])).toEqual({ kind: "none" });
    expect(state([run(9), run(10, { name: "lint", status: "in_progress", conclusion: null })])).toEqual({ kind: "pending" });
    expect(state([run(9, { conclusion: "success" })])).toEqual({ kind: "none" });
    expect(state([run(9, { conclusion: "cancelled" }), run(10, { name: "lint", conclusion: "skipped" }), run(11, { name: "x", conclusion: "action_required" })]))
      .toEqual({ kind: "none" });
    expect(state([run(9, { conclusion: "timed_out" })])).toMatchObject({ kind: "failed", runs: [{ id: 9 }] });
  });

  it("waits until the newest run is settled, and ignores runs of another head or branch", () => {
    expect(state([run(9, { created_at: "2026-11-30T11:59:00.000Z" })])).toEqual({ kind: "pending" });
    expect(state([run(9, { head_sha: "c".repeat(40) }), run(10, { head_branch: "main" })])).toEqual({ kind: "none" });
  });

  it("tells workflows apart by id, so two workflows with one name are both judged", () => {
    expect(state([run(9, { workflow_id: 1 }), run(12, { workflow_id: 2, conclusion: "success" })])).toMatchObject({ kind: "failed", runs: [{ id: 9 }] });
    expect(state([run(9, { workflow_id: 1 }), run(12, { workflow_id: 1, name: "renamed", conclusion: "success" })])).toEqual({ kind: "none" });
  });

  it("counts only each workflow's latest run, so a passing re-run replaces the failed one", () => {
    expect(state([run(9), run(12, { conclusion: "success" })])).toEqual({ kind: "none" });
    expect(state([run(12), run(9, { conclusion: "success" })])).toMatchObject({ kind: "failed", runs: [{ id: 12 }] });
  });

  it("signs a failure by its failed job names, in any order", () => {
    const a = ciSignature([{ workflow: "ci", job: "test" }, { workflow: "ci", job: "lint" }]);
    expect(ciSignature([{ workflow: "ci", job: "lint" }, { workflow: "ci", job: "test" }, { workflow: "ci", job: "lint" }])).toBe(a);
    expect(ciSignature([{ workflow: "ci", job: "test" }])).not.toBe(a);
  });

  it("dispatches a fresh CI failure on the current head, once per head sha", () => {
    expect(decideCi({ ci: failure() })).toEqual({
      kind: "dispatch", event_ids: [`ci:${HEAD}`], review_ids: [], ci: { ...failure(), repeats: 0 }, max_usd: 5,
    });
    const taken = ledger({ runs: [{ run_id: "run-2", event_ids: [`ci:${HEAD}`], outcome: "succeeded", consumed_usd: 1 }] });
    expect(decideCi({ ledger: taken, ci: failure() })).toEqual({ kind: "idle" });
    expect(decideCi({ ci: failure({ head_sha: "c".repeat(40) }) })).toEqual({ kind: "idle" });
    expect(decideCi({ ci: failure(), ciEnabled: false })).toEqual({ kind: "idle" });
  });

  it("takes a review and a CI failure into one run", () => {
    expect(decideCi({ ci: failure(), reviews: [101] })).toMatchObject({ kind: "dispatch", event_ids: ["review:101", `ci:${HEAD}`], review_ids: [101] });
  });

  it("counts the same failure coming back after a CI follow-up, and halts at the limit", () => {
    expect(decideCi({ ledger: ledger({ last_ci_signature: "sig-a" }), ci: failure() })).toMatchObject({ kind: "dispatch", ci: { repeats: 1 } });
    expect(decideCi({ ledger: ledger({ last_ci_signature: "sig-b", consecutive_failures: { run: 0, ci: 1 } }), ci: failure() }))
      .toMatchObject({ kind: "dispatch", ci: { repeats: 0 } });
    expect(decideCi({ ledger: ledger({ last_ci_signature: "sig-a", consecutive_failures: { run: 0, ci: 1 } }), ci: failure() }))
      .toEqual({ kind: "halt", reason: "ci_repeated" });
    expect(haltMessage("ci_repeated", policy)).toContain("2 回続いた");
  });

  it("takes the CI signature from a CI run once it ran, never from an unfinished or superseded one", () => {
    const ciRecord = (state: RunRecord["state"], superseded = false) => followUpRecord("run-2", state, {
      follow_up: {
        pull_request: { number: 12, url: "https://github.com/owner/repo/pull/12" }, origin_run_id: "run-1", head_sha: HEAD,
        trigger: { event_ids: [`ci:${HEAD}`], review_ids: [], ci: { head_sha: HEAD, run_ids: [9], signature: "sig-a", repeats: 1 } },
        ...(superseded ? { superseded: true as const } : {}),
      },
    });
    expect(reconcileLedger(ledger(), [ciRecord("running")])).not.toHaveProperty("last_ci_signature");
    expect(reconcileLedger(ledger(), [ciRecord("blocked", true)])).not.toHaveProperty("last_ci_signature");
    expect(reconcileLedger(ledger(), [ciRecord("succeeded")])).toMatchObject({ last_ci_signature: "sig-a", consecutive_failures: { run: 0, ci: 1 } });
    expect(reconcileLedger(ledger(), [ciRecord("failed")])).toMatchObject({ last_ci_signature: "sig-a", consecutive_failures: { run: 1, ci: 1 } });
  });

  it("keeps the earlier signature when a later CI run was superseded", () => {
    const record = followUpRecord("run-2", "running", {
      follow_up: {
        pull_request: { number: 12, url: "https://github.com/owner/repo/pull/12" }, origin_run_id: "run-1", head_sha: HEAD,
        trigger: { event_ids: [`ci:${HEAD}`], review_ids: [], ci: { head_sha: HEAD, run_ids: [9], signature: "sig-a", repeats: 1 } },
      },
    });
    const counted = ledger({ last_ci_signature: "sig-z", consecutive_failures: { run: 0, ci: 0 } });
    const superseded = { ...record, state: "blocked" as const, follow_up: { ...record.follow_up!, superseded: true as const } };
    expect(reconcileLedger(counted, [superseded])).toMatchObject({ last_ci_signature: "sig-z", consecutive_failures: { run: 0, ci: 0 } });
  });

  it("makes a bounded ci finding from the job names and the redacted end of the log", () => {
    const job = { job_id: 77, workflow: "ci\nflow", job: "test", conclusion: "failure" as const };
    const token = `ghp_${"x".repeat(36)}`;
    const finding = ciFinding(job, `${"a".repeat(20_000)}\nerror: expected 1 ${token}`);
    expect(finding).toMatchObject({ id: "ci-77", kind: "ci" });
    expect(finding.body).toContain("Workflow: ci flow\nJob: test\nConclusion: failure\nLog (last part):\n");
    expect(finding.body).toContain("error: expected 1 [REDACTED]");
    expect(finding.body).not.toContain(token);
    expect(Array.from(finding.body).length).toBeLessThanOrEqual(MAX_FOLLOW_UP_FINDING_BODY);
    expect(ciFinding(job, undefined).body).toContain("Log: could not be read");
    expect(ciFinding({ ...job, job: "j".repeat(500) }, "x").body).toContain(`Job: ${"j".repeat(199)}…`);
  });

  it("redacts private keys and common token forms", () => {
    // Built at run time so the repository's secret scanner does not see literal credentials in the test.
    const key = ["-----BEGIN RSA ", "PRIVATE KEY-----\nabc\n-----END RSA ", "PRIVATE KEY-----"].join("");
    const aws = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
    expect(redactSecrets(`${key} ${aws} ${["xo", "xb-1234567890-abc"].join("")} ${["sk-", "ant-abcdefghijkl"].join("")}`))
      .toBe("[REDACTED] [REDACTED] [REDACTED] [REDACTED]");
  });
});
