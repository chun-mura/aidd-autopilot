import type { RunRequest } from "@aidd-autopilot/contracts";
import type { RunRecord } from "./run-record.js";

export { MAX_FOLLOW_UP_FINDING_BODY, MAX_FOLLOW_UP_FINDINGS } from "@aidd-autopilot/contracts";

/** One finding a follow-up run is asked to address, as pinned into its request. */
export type FollowUpFinding = NonNullable<RunRequest["follow_up"]>["findings"][number];

/** What a pull request's follow-ups may use. Resolved from the host config, narrowed by the repository config. */
export interface FollowUpPolicy {
  /** Start a follow-up on a trusted "changes requested" review. */
  review: boolean;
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
    max_runs_per_pull_request: DEFAULT_FOLLOW_UP_MAX_RUNS,
    max_usd_per_pull_request: maxUsdPerTask,
    max_consecutive_failures: DEFAULT_FOLLOW_UP_MAX_CONSECUTIVE_FAILURES,
    poll_interval_seconds: DEFAULT_FOLLOW_UP_POLL_INTERVAL_SECONDS,
  };
}

export type FollowUpHaltReason = "max_runs" | "budget" | "consecutive_failures" | "head_mismatch";

/** One follow-up run the ledger knows about. `outcome` is set once, when the run is seen terminal. */
export interface FollowUpLedgerRun {
  run_id: string;
  /** Trigger events the run took (`review:<id>`). A superseded run gives its events back. */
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
  consecutive_failures: { run: number };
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
    if (entry.outcome === "succeeded") failures = 0;
    else if (entry.outcome === "failed") failures += 1;
    changed = true;
  }
  if (!changed) return ledger;
  return { ...ledger, runs, consecutive_failures: { ...ledger.consecutive_failures, run: failures } };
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
  | { kind: "dispatch"; event_ids: string[]; review_ids: number[]; max_usd: number };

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
}): FollowUpDecision {
  const { ledger, pullRequest, policy } = input;
  if (pullRequest.state !== "open" || pullRequest.merged) return { kind: "close" };
  if (pullRequest.head.repository?.toLowerCase() !== ledger.repository.toLowerCase()
    || pullRequest.head.ref !== ledger.branch || !ledger.branch.startsWith("aidd/")) {
    return { kind: "halt", reason: "head_mismatch" };
  }
  const processed = processedEvents(ledger);
  const fresh = policy.review ? input.reviews.filter((review) => !processed.has(reviewEventId(review.id))) : [];
  if (fresh.length === 0) return { kind: "idle" };
  if (pullRequest.mergeable_state === "unknown") return { kind: "wait" };
  if (pullRequest.mergeable_state === "dirty") {
    return { kind: "conflict", key: `follow-up-conflict:${ledger.repository}#${ledger.number}:${pullRequest.head.sha}:${pullRequest.base.sha}` };
  }
  const counted = ledger.runs.filter((run) => run.outcome !== "superseded").length;
  if (counted >= policy.max_runs_per_pull_request) return { kind: "halt", reason: "max_runs" };
  const remaining = policy.max_usd_per_pull_request - input.committedUsd;
  if (remaining <= 0) return { kind: "halt", reason: "budget" };
  if (ledger.consecutive_failures.run >= policy.max_consecutive_failures) return { kind: "halt", reason: "consecutive_failures" };
  const ids = fresh.map((review) => review.id).sort((first, second) => first - second);
  return { kind: "dispatch", event_ids: ids.map(reviewEventId), review_ids: ids, max_usd: Math.min(input.taskMaxUsd, remaining) };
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
