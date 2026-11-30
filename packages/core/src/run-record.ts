import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import type { RunOrigin } from "./budget.js";
import type { BlockReasonCode } from "./notifications.js";

export type RunState =
  | "queued"
  | "starting"
  | "running"
  | "retry_wait"
  | "collecting"
  | "succeeded"
  | "needs_info"
  | "blocked"
  | "failed"
  /** Terminal: the design-document pull request is open and a human splits the Issue with /aidd:issue-split. */
  | "split_proposed";

export interface WorkflowRef {
  id: string;
  version: string;
}

/** Approval that allows a repository's content to be sent to the model API. Copied into each run. */
export interface ModelDataPolicy {
  classification: string;
  approved_by: string;
  approved_on: string;
}

export interface RunRecord {
  run_id: string;
  /** Absent for an Issue run. A follow_up run adds commits to an existing autopilot pull request. */
  kind?: "follow_up";
  /** Present exactly when `kind` is follow_up. */
  follow_up?: FollowUpRunState;
  state: RunState;
  state_changed_at: string;
  attempt: number;
  workflow: WorkflowRef;
  runner_image_digest: string;
  /** Digest of the egress proxy image the run's stages were started with. Absent on records written before it was pinned. */
  proxy_image_digest?: string;
  adapter_versions: Record<string, string>;
  request?: RunRequest;
  /** Who asked for the run. Absent: an Issue a human queued (records written before origins existed included). */
  origin?: RunOrigin;
  execution_ids?: string[];
  /** Commit the run's workspace was prepared from (host-verified fixed copy). */
  base_sha?: string;
  started_at?: string;
  task_limits?: RunRequest["limits"];
  consumed_usd?: number;
  result?: RunResult;
  /** Egress proxy denials across the run's stages, from the result's egress-denials artifact. Absent until a result is recorded. */
  egress_denied_count?: number;
  pull_request_url?: string;
  /** The knowledge proposal's pull request (Issue #30), or why it could not be opened (the work pull request was told). */
  knowledge_pull_request?: { url: string } | { error: string };
  runner_cleanup_completed?: boolean;
  /** Approval in force when this run was dispatched. Retries keep the original approval. */
  model_data_policy?: ModelDataPolicy;
  /** The repository config this run was dispatched with. `blob_sha` is null when the repository has no config file. */
  repository_config?: { blob_sha: string | null; base_branch: string };
  /** The message the run was blocked with, kept after GitHub accepted it so status can show why. */
  block_reason?: string;
  /** A blocked notice GitHub has not accepted yet. The run is terminal only after delivery. */
  pending_notice?: {
    kind: "blocked";
    message: string;
    /** Absent on notices recorded before block reasons had codes; the controller then derives one from `origin`. */
    code?: BlockReasonCode;
    origin?: "emergency_stop";
  };
  /** Set when GitHub permanently rejected the blocked notice; the run is blocked without it. */
  notification_error?: string;
  /** Reconciliation failures so far; the run is blocked after the bound in failure.ts. */
  transient_failures?: number;
  /** Earliest time a retry_wait run may be relaunched (exponential backoff). */
  next_attempt_at?: string;
}

/** What a follow-up run was dispatched for, pinned when it was queued. */
export interface FollowUpRunState {
  pull_request: { number: number; url: string };
  /** The Issue run that opened the pull request. */
  origin_run_id: string;
  /** The pull request head the run starts from. Publish pushes only if the remote branch is still here. */
  head_sha: string;
  trigger: {
    /** Event ids the run took, such as `review:<id>`. Recorded here before the ledger, so a crash never loses them. */
    event_ids: string[];
    review_ids: number[];
    /** The CI failure the run took: its head, failed runs, and signature. Absent for a review-only follow-up. */
    ci?: { head_sha: string; run_ids: number[]; signature: string; repeats: number };
  };
  /** Set when the pull request head moved before launch: the run started nothing and its events are given back. */
  superseded?: true;
}

export interface RunStore {
  load(runId: string): Promise<RunRecord | undefined>;
  save(record: RunRecord): Promise<void>;
}
