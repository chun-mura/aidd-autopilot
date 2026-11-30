import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import type { AutomationState, FireRecord, WorkflowRunSummary } from "./automation.js";
import type { RiskLabel } from "./review-risk.js";

export interface TaskRef {
  provider: string;
  repository: string;
  issue_number: number;
  display_name?: string;
  size?: "S" | "M" | "L";
  /**
   * Set only for an Issue this controller opened for an automation: the Issue carries the automation marker and
   * its author is this controller's own App bot. Never written into a run request.
   */
  origin?: { kind: "automation"; automation_id: string; fire_id: string };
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

/** An open automation Issue that has not reached a pull request yet (no aidd:done or aidd:split-proposed). */
export interface PendingAutomationIssue {
  issue_number: number;
  automation_id: string;
  fire_id: string;
}

/** The GitHub side of automations. Only the controller calls it; a preflight never does. */
export interface AutomationIssueSink {
  listPendingAutomationIssues(repository: string): Promise<PendingAutomationIssue[]>;
  /**
   * Opens the Issue with the aidd:run and aidd:automation labels and the fire's marker, or returns the Issue a
   * previous attempt of the same fire opened (created at or after `created_after`).
   */
  createAutomationIssue(input: {
    repository: string;
    automation_id: string;
    fire_id: string;
    title: string;
    body: string;
    created_after: string;
  }): Promise<number>;
}

/** Completed GitHub Actions runs, read with the controller's actions:read permission. */
export interface WorkflowRunSource {
  /** The most recent completed push runs on one branch. */
  listCompletedRuns(input: { repository: string; branch: string }): Promise<WorkflowRunSummary[]>;
  /** Names of the failed jobs of one run's latest attempt. Untrusted text: the caller bounds and escapes it. */
  listFailedJobNames(input: { repository: string; run_id: number }): Promise<string[]>;
}

export interface PreflightOutcome {
  exit_code: number;
  timed_out: boolean;
  /** Sanitized, at most 1 KiB. Kept in the controller's own state only, never sent to GitHub. */
  output_tail: string;
}

/** Runs a fire's preflight in a container without network or secrets, on the base commit's fixed copy. */
export interface AutomationPreflight {
  /** Writes the fixed copy of the base branch's head for the fire. */
  prepare(input: { fire_id: string; repository: string; base_branch: string }): Promise<void>;
  run(input: { fire_id: string; repository: string; commands: string[]; timeout_seconds: number }): Promise<PreflightOutcome>;
  /** Removes the fire's containers and its fixed copy. Throws when a labeled resource remains. */
  cleanup(fireId: string): Promise<void>;
}

export interface AutomationStateStore {
  load(repository: string, automationId: string): Promise<AutomationState | undefined>;
  /** Read-modify-write under a per-automation lock, so a tick and a worker never lose each other's change. */
  update(repository: string, automationId: string, change: (current: AutomationState | undefined) => AutomationState | undefined): Promise<void>;
  list(): Promise<AutomationState[]>;
  remove(repository: string, automationId: string): Promise<void>;
}

export interface FireStore {
  load(fireId: string): Promise<FireRecord | undefined>;
  save(record: FireRecord): Promise<void>;
  list(): Promise<FireRecord[]>;
}
