import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import type { RiskLabel } from "./review-risk.js";

export interface TaskRef {
  provider: string;
  repository: string;
  issue_number: number;
  display_name?: string;
  size?: "S" | "M" | "L";
}

export interface IssueContext {
  title: string;
  body: string;
  comments: Array<{ author: string; body: string }>;
}

export interface PullRequestInput {
  branch: string;
  /** Branch the pull request targets. */
  base: string;
  title: string;
  body: string;
  idempotency_key: string;
}

export interface IssueSource {
  /** Queued Issues, oldest first across every repository. Dispatch fills its slots in this order. */
  listQueued(): Promise<TaskRef[]>;
  /** Queued Issues whose size labels conflict. They are never dispatched; the controller blocks them. Listing is read-only. */
  listSizeConflicts(): Promise<TaskRef[]>;
  /** needs-info Issues with a trusted answer, oldest first. They are dispatched before queued Issues. */
  listResumable(): Promise<TaskRef[]>;
  questionRoundCount(task: TaskRef): Promise<number>;
  fetchContext(task: TaskRef): Promise<IssueContext>;
  markQueued(task: TaskRef): Promise<void>;
  markRunning(task: TaskRef): Promise<void>;
  markNeedsInfo(task: TaskRef, questions: string[], idempotencyKey: string): Promise<void>;
  markBlocked(task: TaskRef, message: string, idempotencyKey: string): Promise<void>;
  publishPullRequest(task: TaskRef, input: PullRequestInput): Promise<string>;
  markDone(task: TaskRef, pullRequestUrl: string, idempotencyKey: string): Promise<void>;
  /** Posts `comment` once per idempotency key, then sets the aidd:split-proposed state label. The adapter adds no text. */
  markSplitProposed(task: TaskRef, comment: string, idempotencyKey: string): Promise<void>;
}

/**
 * GitHub operations for knowledge proposals (Issue #30). Kept apart from IssueSource: a controller without it never
 * proposes knowledge. It only reads and opens pull requests and comments; it never approves or merges.
 */
export interface KnowledgePullRequestSource {
  /** Open pull requests of the repository that carry the aidd:knowledge label. */
  countOpenKnowledgePullRequests(repository: string): Promise<number>;
  /** Opens the pull request with the aidd:knowledge label, idempotently by `idempotency_key` like publishPullRequest. */
  publishKnowledgePullRequest(task: TaskRef, input: PullRequestInput): Promise<string>;
  /** Comments on a pull request of the task's repository once per idempotency key. */
  commentOnPullRequest(task: TaskRef, pullRequestUrl: string, body: string, idempotencyKey: string): Promise<void>;
}

/**
 * Applies a review risk label to a pull request the controller opened. Only labels from RISK_LABELS are passed;
 * creating a missing label and adding one already present are both no-ops on retry. Nothing is approved or merged.
 */
export interface PullRequestLabeler {
  applyRiskLabel(task: TaskRef, pullRequestUrl: string, label: RiskLabel): Promise<void>;
}

export type SplitTrigger = "review" | "size_label";

/**
 * The fixed texts of a split proposal. The workflow pack owns them (they name its commands); core passes
 * only values it has validated, so no model text reaches GitHub through them.
 */
export interface SplitMessages {
  pullRequest(input: { issue_number: number; doc_path: string }): { title: string; body: string };
  comment(input: { issue_number: number; pull_request_url: string; doc_path: string; split_trigger: SplitTrigger }): string;
}

export interface PullRequestPolicySource {
  assertPullRequestRequired(repository: string, branch: string): Promise<void>;
}

export interface LaunchedRun {
  run_id: string;
  /** Base commit the run's workspace was prepared from. Recorded in the RunRecord. */
  base_sha?: string;
}

export interface RunnerLauncher {
  launch(requestPath: string): Promise<LaunchedRun>;
  collect(run: LaunchedRun): Promise<unknown>;
  cleanup(run: LaunchedRun): Promise<void>;
}

export interface RunArtifacts {
  writeRequest(request: RunRequest): Promise<string>;
  readResult(runId: string): Promise<unknown>;
  writeResult(result: RunResult): Promise<void>;
}
