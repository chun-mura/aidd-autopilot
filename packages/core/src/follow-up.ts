import { createHash } from "node:crypto";
import { MAX_FOLLOW_UP_CI_JOBS, MAX_FOLLOW_UP_FINDING_BODY, type RunRequest } from "@aidd-autopilot/contracts";
import type { RunRecord } from "./run-record.js";

export { MAX_FOLLOW_UP_CI_JOBS, MAX_FOLLOW_UP_FINDING_BODY, MAX_FOLLOW_UP_FINDINGS } from "@aidd-autopilot/contracts";

/** One finding a follow-up run is asked to address, as pinned into its request. */
export type FollowUpFinding = NonNullable<RunRequest["follow_up"]>["findings"][number];

/** What a pull request's follow-ups may use. Resolved from the host config, narrowed by the repository config. */
export interface FollowUpPolicy {
  /** Start a follow-up on a trusted "changes requested" review. */
  review: boolean;
  /** Start a follow-up on a failed GitHub Actions run on the pull request head. */
  ci: boolean;
  max_runs_per_pull_request: number;
  max_usd_per_pull_request: number;
  max_consecutive_failures: number;
  poll_interval_seconds: number;
}

export const DEFAULT_FOLLOW_UP_MAX_RUNS = 3;
export const DEFAULT_FOLLOW_UP_MAX_CONSECUTIVE_FAILURES = 2;
export const DEFAULT_FOLLOW_UP_POLL_INTERVAL_SECONDS = 300;

/** The host policy when the config names none: three runs, one task budget, two failures in a row, five-minute polling. */
export function defaultFollowUpPolicy(maxUsdPerTask: number): FollowUpPolicy {
  return {
    review: true,
    ci: true,
    max_runs_per_pull_request: DEFAULT_FOLLOW_UP_MAX_RUNS,
    max_usd_per_pull_request: maxUsdPerTask,
    max_consecutive_failures: DEFAULT_FOLLOW_UP_MAX_CONSECUTIVE_FAILURES,
    poll_interval_seconds: DEFAULT_FOLLOW_UP_POLL_INTERVAL_SECONDS,
  };
}

export type FollowUpHaltReason = "max_runs" | "budget" | "consecutive_failures" | "head_mismatch" | "ci_repeated";

/** One follow-up run the ledger knows about. `outcome` is set once, when the run is seen terminal. */
export interface FollowUpLedgerRun {
  run_id: string;
  /** Trigger events the run took (`review:<id>`, `ci:<head sha>`). A superseded run gives its events back. */
  event_ids: string[];
  outcome?: "succeeded" | "failed" | "superseded";
  consumed_usd?: number;
}

/**
 * Per-pull-request record of an autopilot pull request. Only a pull request with a ledger is followed up. It
 * outlives the RunRecords it lists (prune removes those), so counts, spend, and processed events never reset;
 * it is removed only after the pull request closed.
 */
export interface FollowUpLedger {
  schema_version: 1;
  repository: string;
  number: number;
  url: string;
  /** The pull request's head branch, created by the origin run. A follow-up pushes only to this branch. */
  branch: string;
  origin_run_id: string;
  issue_number: number;
  created_at: string;
  runs: FollowUpLedgerRun[];
  /** Idempotency keys of the halt and conflict comments already posted. */
  notified: string[];
  /**
   * `run`: follow-ups that ended blocked or failed in a row. `ci`: how many times in a row the same CI failure
   * (by signature) came back on a new head after a CI follow-up.
   */
  consecutive_failures: { run: number; ci?: number };
  /** The signature of the CI failure the last CI follow-up took. */
  last_ci_signature?: string;
  halted?: { reason: FollowUpHaltReason; at: string };
  closed?: { at: string };
  last_polled_at?: string;
}

export interface FollowUpLedgerStore {
  list(): Promise<FollowUpLedger[]>;
  load(repository: string, number: number): Promise<FollowUpLedger | undefined>;
  save(ledger: FollowUpLedger): Promise<void>;
}

/** The parts of a pull request the follow-up decision reads. */
export interface PullRequestSnapshot {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  /** `repository` is null when the head repository was deleted. */
  head: { ref: string; sha: string; repository: string | null };
  base: { ref: string; sha: string };
  /** GitHub's `mergeable_state`: "dirty" is a conflict with the base, "unknown" is not computed yet. */
  mergeable_state: string;
}

/** A trusted review that still requests changes, as the adapter filtered it. */
export interface ChangesRequestedReview {
  id: number;
  author: string;
}

export interface PullRequestSource {
  readPullRequest(repository: string, number: number): Promise<PullRequestSnapshot>;
  /**
   * CHANGES_REQUESTED reviews by OWNER, MEMBER, or COLLABORATOR authors whose latest decisive review is still
   * CHANGES_REQUESTED. Dismissed reviews and reviews by any other association are never returned.
   */
  listChangesRequestedReviews(repository: string, number: number): Promise<ChangesRequestedReview[]>;
  /**
   * The bodies and inline comments of the given reviews, each comment limited to its review's author. A review
   * that no longer requests changes is left out. Bodies are bounded to the request contract.
   */
  readReviewFindings(repository: string, number: number, reviewIds: readonly number[]): Promise<FollowUpFinding[]>;
  commentOnPullRequest(repository: string, number: number, body: string, idempotencyKey: string): Promise<void>;
  replyToReviewComment(repository: string, number: number, commentId: number, body: string, idempotencyKey: string): Promise<void>;
  setPullRequestRunning(repository: string, number: number, running: boolean): Promise<void>;
}

/** The pull request head moved after dispatch pinned it. The run starts nothing and gives its events back. */
export class PullRequestHeadMovedError extends Error {
  constructor(message = "Pull request head moved after the follow-up was dispatched") {
    super(message);
    this.name = "PullRequestHeadMovedError";
  }
}

export function reviewEventId(reviewId: number): string {
  return `review:${reviewId}`;
}

/** The follow-up RunRecords of one pull request, oldest dispatch first. */
export function followUpRecordsOf(ledger: Pick<FollowUpLedger, "repository" | "number">, records: readonly RunRecord[]): RunRecord[] {
  return records
    .filter((record) => record.kind === "follow_up" && record.follow_up?.pull_request.number === ledger.number
      && record.request?.task.repository === ledger.repository)
    .sort((first, second) => (first.started_at ?? first.state_changed_at).localeCompare(second.started_at ?? second.state_changed_at));
}

/**
 * Brings the ledger up to date with the RunRecords. A follow-up record the ledger does not list yet is added
 * with its events (the dispatch saved the record and then died before the ledger). A terminal record is
 * accounted once: its spend, and its success (resets the failure count) or failure (counts one more). A
 * superseded run spent nothing and gives its events back. Pure; returns the same object when nothing changed.
 */
export function reconcileLedger(ledger: FollowUpLedger, records: readonly RunRecord[]): FollowUpLedger {
  let changed = false;
  const runs = ledger.runs.map((run) => ({ ...run, event_ids: [...run.event_ids] }));
  let failures = ledger.consecutive_failures.run;
  let lastCiSignature = ledger.last_ci_signature;
  let ciRepeats = ledger.consecutive_failures.ci;
  for (const record of followUpRecordsOf(ledger, records)) {
    let entry = runs.find((run) => run.run_id === record.run_id);
    if (entry === undefined) {
      entry = { run_id: record.run_id, event_ids: [...(record.follow_up?.trigger.event_ids ?? [])] };
      runs.push(entry);
      changed = true;
    }
    if (entry.outcome !== undefined || !isTerminal(record.state) || record.pending_notice !== undefined) continue;
    entry.outcome = record.follow_up?.superseded === true ? "superseded" : record.state === "succeeded" ? "succeeded" : "failed";
    entry.consumed_usd = record.consumed_usd ?? 0;
    // A CI attempt counts only once it ran: a superseded run started nothing, so it leaves the repeat count alone.
    const ci = record.follow_up?.trigger.ci;
    if (ci !== undefined && entry.outcome !== "superseded") {
      lastCiSignature = ci.signature;
      ciRepeats = ci.repeats;
    }
    if (entry.outcome === "succeeded") failures = 0;
    else if (entry.outcome === "failed") failures += 1;
    changed = true;
  }
  if (!changed) return ledger;
  return {
    ...ledger,
    runs,
    consecutive_failures: { ...ledger.consecutive_failures, run: failures, ...(ciRepeats === undefined ? {} : { ci: ciRepeats }) },
    ...(lastCiSignature === undefined ? {} : { last_ci_signature: lastCiSignature }),
  };
}

/** Events a non-superseded follow-up already took. They never start another run. */
export function processedEvents(ledger: FollowUpLedger): Set<string> {
  return new Set(ledger.runs.filter((run) => run.outcome !== "superseded").flatMap((run) => run.event_ids));
}

/** Spend counted against the pull request budget: what finished runs consumed, plus each unfinished run's budget. */
export function committedUsd(ledger: FollowUpLedger, records: readonly RunRecord[]): number {
  let total = 0;
  for (const run of ledger.runs) {
    if (run.outcome !== undefined) {
      total += run.consumed_usd ?? 0;
      continue;
    }
    const record = records.find((candidate) => candidate.run_id === run.run_id);
    const reserved = record?.task_limits?.max_usd ?? record?.request?.limits.max_usd;
    total += reserved ?? 0;
  }
  return total;
}

export type FollowUpDecision =
  | { kind: "close" }
  | { kind: "halt"; reason: FollowUpHaltReason }
  /** Nothing to do now; the poll counts. */
  | { kind: "idle" }
  /** GitHub has not computed mergeability yet; the next tick asks again. */
  | { kind: "wait" }
  | { kind: "conflict"; key: string }
  | { kind: "dispatch"; event_ids: string[]; review_ids: number[]; ci?: FollowUpCiTrigger; max_usd: number };

/**
 * Decides what one polled pull request needs, in the design's order: closed, head mismatch, new trusted
 * review events, conflict, caps (runs, budget, consecutive failures), then dispatch. Pure.
 */
export function decideFollowUp(input: {
  ledger: FollowUpLedger;
  pullRequest: PullRequestSnapshot;
  reviews: readonly ChangesRequestedReview[];
  policy: FollowUpPolicy;
  /** What the pull request's follow-ups have consumed or reserved so far. */
  committedUsd: number;
  /** The per-task budget a single run may use at most. */
  taskMaxUsd: number;
  /** A settled CI failure on the current head, or undefined when there is none (passed, pending, or not read). */
  ci?: CiFailure;
}): FollowUpDecision {
  const { ledger, pullRequest, policy } = input;
  if (pullRequest.state !== "open" || pullRequest.merged) return { kind: "close" };
  if (pullRequest.head.repository?.toLowerCase() !== ledger.repository.toLowerCase()
    || pullRequest.head.ref !== ledger.branch || !ledger.branch.startsWith("aidd/")) {
    return { kind: "halt", reason: "head_mismatch" };
  }
  const processed = processedEvents(ledger);
  const fresh = policy.review ? input.reviews.filter((review) => !processed.has(reviewEventId(review.id))) : [];
  // One CI event per head sha: a failure on a head that already had a follow-up never starts another.
  const ci = policy.ci && input.ci !== undefined && input.ci.head_sha === pullRequest.head.sha
    && !processed.has(ciEventId(input.ci.head_sha)) ? input.ci : undefined;
  if (fresh.length === 0 && ci === undefined) return { kind: "idle" };
  if (pullRequest.mergeable_state === "unknown") return { kind: "wait" };
  if (pullRequest.mergeable_state === "dirty") {
    return { kind: "conflict", key: `follow-up-conflict:${ledger.repository}#${ledger.number}:${pullRequest.head.sha}:${pullRequest.base.sha}` };
  }
  const counted = ledger.runs.filter((run) => run.outcome !== "superseded").length;
  if (counted >= policy.max_runs_per_pull_request) return { kind: "halt", reason: "max_runs" };
  const remaining = policy.max_usd_per_pull_request - input.committedUsd;
  if (remaining <= 0) return { kind: "halt", reason: "budget" };
  if (ledger.consecutive_failures.run >= policy.max_consecutive_failures) return { kind: "halt", reason: "consecutive_failures" };
  let trigger: FollowUpCiTrigger | undefined;
  if (ci !== undefined) {
    const repeats = ledger.last_ci_signature === ci.signature ? (ledger.consecutive_failures.ci ?? 0) + 1 : 0;
    if (repeats >= policy.max_consecutive_failures) return { kind: "halt", reason: "ci_repeated" };
    trigger = { head_sha: ci.head_sha, run_ids: [...ci.run_ids], signature: ci.signature, repeats };
  }
  const ids = fresh.map((review) => review.id).sort((first, second) => first - second);
  return {
    kind: "dispatch",
    event_ids: [...ids.map(reviewEventId), ...(trigger === undefined ? [] : [ciEventId(trigger.head_sha)])],
    review_ids: ids,
    ...(trigger === undefined ? {} : { ci: trigger }),
    max_usd: Math.min(input.taskMaxUsd, remaining),
  };
}

/** A failed GitHub Actions run, as the adapter read it. `name` is the workflow name: untrusted text. */
export interface CiRun {
  id: number;
  name: string;
  /** Identifies the workflow; the name can be shared or changed. Runs are grouped by it when present. */
  workflow_id?: number;
  head_sha: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  created_at: string;
}

/** A failed job of a failed run. Names are untrusted text. */
export interface FailedCiJob {
  job_id: number;
  workflow: string;
  job: string;
  conclusion: "failure" | "timed_out";
}

/** GitHub Actions, read with the controller's actions:read permission. Only GitHub Actions is followed. */
export interface CiSource {
  /** The workflow runs of `head_sha` on `branch`, any status and event. */
  listHeadRuns(input: { repository: string; branch: string; head_sha: string }): Promise<CiRun[]>;
  /** The latest attempt's failed or timed-out jobs of one run, with their workflow's name. */
  listFailedJobs(input: { repository: string; run_id: number }): Promise<FailedCiJob[]>;
  /** The end of a job's log, bounded by the adapter, or undefined when it could not be read. Untrusted text. */
  readJobLogTail(input: { repository: string; job_id: number }): Promise<string | undefined>;
}

/** A settled CI failure on one head: every run of the head completed, and at least one failed or timed out. */
export interface CiFailure {
  head_sha: string;
  run_ids: number[];
  signature: string;
}

/** What a CI follow-up took, pinned into its RunRecord. */
export interface FollowUpCiTrigger extends CiFailure {
  /** How many times in a row this signature came back after a CI follow-up (0 for a new one). */
  repeats: number;
}

/** Runs are judged only this long after the newest one was created, so a workflow that starts late is not missed. */
export const CI_SETTLE_SECONDS = 120;

export function ciEventId(headSha: string): string {
  return `ci:${headSha}`;
}

export type CiState = { kind: "none" } | { kind: "pending" } | { kind: "failed"; runs: CiRun[] };

/**
 * Judges the CI of one head from its runs. Only each workflow's latest run counts (a re-run replaces the
 * earlier one); workflows are told apart by `workflow_id`, or by name when the id is missing. Cancelled, skipped, and action_required are not failures. Pure.
 */
export function ciStateOf(runs: readonly CiRun[], input: { branch: string; head_sha: string; now: Date }): CiState {
  const latest = new Map<string, CiRun>();
  for (const run of runs) {
    if (run.head_sha !== input.head_sha || run.head_branch !== input.branch) continue;
    const key = run.workflow_id === undefined ? `name:${run.name}` : `id:${run.workflow_id}`;
    const current = latest.get(key);
    if (current === undefined || run.id > current.id) latest.set(key, run);
  }
  const relevant = [...latest.values()];
  if (relevant.length === 0) return { kind: "none" };
  if (relevant.some((run) => run.status !== "completed")) return { kind: "pending" };
  const newest = Math.max(...relevant.map((run) => Date.parse(run.created_at)));
  if (!Number.isFinite(newest) || input.now.getTime() - newest < CI_SETTLE_SECONDS * 1000) return { kind: "pending" };
  const failed = relevant.filter((run) => run.conclusion === "failure" || run.conclusion === "timed_out");
  return failed.length === 0 ? { kind: "none" } : { kind: "failed", runs: failed.sort((first, second) => first.id - second.id) };
}

/** Identifies a CI failure by which jobs failed, so the same failure coming back after a fix is recognized. */
export function ciSignature(jobs: readonly Pick<FailedCiJob, "workflow" | "job">[]): string {
  const names = [...new Set(jobs.map((job) => `${job.workflow}/${job.job}`))].sort();
  return createHash("sha256").update(names.join("\n")).digest("hex");
}

/** Bytes of a job's log tail kept for the prompt, before the finding's own bound. */
export const CI_LOG_TAIL_CHARACTERS = 7000;
const MAX_CI_NAME_CHARACTERS = 200;

/**
 * Credentials that CI logs can leak (GitHub does not mask every one). Replacing them lowers the chance of passing
 * one to the model; it is not a boundary.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, pattern) => current.replace(pattern, "[REDACTED]"), text);
}

function boundedName(name: string): string {
  const characters = Array.from(name.replace(/[\u0000-\u001f\u007f]/g, " "));
  return characters.length <= MAX_CI_NAME_CHARACTERS ? characters.join("") : `${characters.slice(0, MAX_CI_NAME_CHARACTERS - 1).join("")}…`;
}

/**
 * One failed job as a `ci` finding: the workflow and job names and the redacted end of its log, bounded to the
 * finding contract. Everything in it is untrusted; the workflow sanitizes it again before it enters a prompt.
 */
export function ciFinding(job: FailedCiJob, logTail: string | undefined): FollowUpFinding {
  const header = [
    `Workflow: ${boundedName(job.workflow)}`,
    `Job: ${boundedName(job.job)}`,
    `Conclusion: ${job.conclusion}`,
  ].join("\n");
  let body: string;
  if (logTail === undefined) {
    body = `${header}\nLog: could not be read`;
  } else {
    const redacted = Array.from(redactSecrets(logTail));
    const room = Math.min(CI_LOG_TAIL_CHARACTERS, MAX_FOLLOW_UP_FINDING_BODY - header.length - 40);
    const tail = redacted.length <= room ? redacted.join("") : redacted.slice(redacted.length - room).join("");
    body = `${header}\nLog (last part):\n${tail}`;
  }
  const characters = Array.from(body);
  return {
    id: `ci-${job.job_id}`,
    kind: "ci",
    body: characters.length <= MAX_FOLLOW_UP_FINDING_BODY ? body : characters.slice(0, MAX_FOLLOW_UP_FINDING_BODY).join(""),
  };
}

/** At most MAX_FOLLOW_UP_CI_JOBS jobs, in run then job order. */
export function selectCiJobs(jobs: readonly FailedCiJob[]): FailedCiJob[] {
  return jobs.slice(0, MAX_FOLLOW_UP_CI_JOBS);
}

export function haltKey(ledger: Pick<FollowUpLedger, "repository" | "number">, reason: FollowUpHaltReason): string {
  return `follow-up-halted:${ledger.repository}#${ledger.number}:${reason}`;
}

/** The fixed comment for a halted pull request. No model or GitHub text is included. */
export function haltMessage(reason: FollowUpHaltReason, policy: FollowUpPolicy): string {
  const stop = "autopilot はこの PR への follow-up run を止めました。残りの指摘は人が対応してください。";
  switch (reason) {
    case "max_runs":
      return `この PR の follow-up run が上限 (${policy.max_runs_per_pull_request} 回) に達したため、${stop}`;
    case "budget":
      return `この PR の follow-up run の予算 (合計 ${policy.max_usd_per_pull_request} USD) を使い切ったため、${stop}`;
    case "consecutive_failures":
      return `follow-up run が ${policy.max_consecutive_failures} 回続けて失敗したため、${stop}`;
    case "head_mismatch":
      return `PR の head が autopilot の作った branch と一致しなくなったため、${stop}`;
    case "ci_repeated":
      return `同じ CI の失敗が follow-up run の後も ${policy.max_consecutive_failures} 回続いたため、${stop}`;
  }
}

export const CONFLICT_MESSAGE = "この PR は base branch とコンフリクトしているため、autopilot は follow-up run を起動しません。"
  + "人がコンフリクトを解消してください。解消した後の head に未対応の変更要求が残っていれば、follow-up run を起動します。";

/** A follow-up disposition as the controller accepts it from the run result. */
export interface FollowUpDisposition {
  finding_id: string;
  status: "fixed" | "deferred" | "rejected";
  evidence?: string[];
  rationale?: string;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Parses the `dispositions` artifact. There is exactly one disposition per finding the request named; a fixed
 * one cites the full ids of commits (the workflow checked they are commits this run added), and the others
 * give a rationale. With `noChanges`, no finding may be fixed.
 */
export function parseFollowUpDispositions(raw: string | undefined, findings: readonly FollowUpFinding[], noChanges: boolean): FollowUpDisposition[] {
  if (raw === undefined) throw new Error("Missing result artifact: dispositions");
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Invalid result artifact: dispositions is not JSON");
  }
  if (!Array.isArray(value)) throw new Error("Invalid result artifact: dispositions is not an array");
  const expected = new Set(findings.map((finding) => finding.id));
  const seen = new Set<string>();
  const parsed: FollowUpDisposition[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error("Invalid result artifact: disposition is not an object");
    const { finding_id: id, status, evidence, rationale } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !expected.has(id) || seen.has(id)) throw new Error("Invalid result artifact: dispositions do not match the findings");
    seen.add(id);
    if (status !== "fixed" && status !== "deferred" && status !== "rejected") throw new Error("Invalid result artifact: disposition status");
    if (rationale !== undefined && typeof rationale !== "string") throw new Error("Invalid result artifact: disposition rationale");
    if (status === "fixed") {
      if (noChanges) throw new Error("Invalid result artifact: a no_changes result has a fixed disposition");
      if (!Array.isArray(evidence) || evidence.length === 0 || !evidence.every((item) => typeof item === "string" && COMMIT_ID.test(item))) {
        throw new Error("Invalid result artifact: a fixed disposition must cite commit ids");
      }
      parsed.push({ finding_id: id, status, evidence: [...evidence as string[]], ...(rationale === undefined ? {} : { rationale }) });
    } else {
      if (typeof rationale !== "string" || rationale.trim().length === 0) throw new Error("Invalid result artifact: disposition rationale is required");
      parsed.push({ finding_id: id, status, rationale });
    }
  }
  if (seen.size !== expected.size) throw new Error("Invalid result artifact: dispositions do not match the findings");
  return parsed;
}

/** Rationale is model output: bounded, and fenced so it cannot mention users, link, or render markup. */
export const MAX_REPLY_RATIONALE = 1000;

export function renderDisposition(disposition: FollowUpDisposition): string {
  const head = disposition.status === "fixed"
    ? `**fixed**: ${disposition.evidence!.map((commit) => `\`${commit.slice(0, 12)}\``).join(", ")}`
    : `**${disposition.status}**`;
  const rationale = disposition.rationale?.trim();
  if (rationale === undefined || rationale.length === 0) return head;
  const bounded = rationale.length > MAX_REPLY_RATIONALE ? `${rationale.slice(0, MAX_REPLY_RATIONALE - 1)}…` : rationale;
  return `${head}\n\n\`\`\`text\n${bounded.replace(/`{3,}/g, "`")}\n\`\`\``;
}

export function replyKey(runId: string, findingId: string): string {
  return `follow-up-reply:${runId}:${findingId}`;
}

/** The inline comment a `comment-<id>` finding answers, or undefined for a review-level finding. */
export function reviewCommentIdOf(finding: FollowUpFinding): number | undefined {
  if (finding.kind !== "review_comment") return undefined;
  const match = /^comment-(\d+)$/.exec(finding.id);
  return match === null ? undefined : Number(match[1]);
}

function isTerminal(state: RunRecord["state"]): boolean {
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed";
}

/** The pull request number in a GitHub pull request URL, or undefined for anything else (shadow and test URLs). */
export function pullRequestNumberOf(url: string): number | undefined {
  const match = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)$/.exec(url);
  return match === null ? undefined : Number(match[1]);
}
