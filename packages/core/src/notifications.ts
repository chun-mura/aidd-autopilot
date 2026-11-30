/**
 * The notification port. The controller tells a human that something needs them (a question, a block, a pull
 * request, a stop) through it, in addition to the Issue labels and comments.
 *
 * An event carries metadata only: repository, Issue and pull-request numbers and URLs, the state, a reason code,
 * and a short reason that the controller wrote itself. It never carries the Issue body, comments, code, the pull
 * request body, or model output, because the receiver is an external service.
 *
 * Delivery is best effort. `notify` must not throw and must not change any run: an adapter records its own
 * failures. Each event has a stable `id` (run id plus transition, or the stop id), so an adapter that records the
 * ids it sent does not notify twice when a transition is repeated after a crash.
 */
export interface Notifier {
  notify(event: NotificationEvent): Promise<void>;
}

/** Why a run or Issue was blocked. The text sent with each code is BLOCK_REASONS[code], never the block message. */
export type BlockReasonCode =
  | "workflow_blocked"
  | "workflow_failed"
  | "retry_exhausted"
  | "task_limit_exhausted"
  | "launch_failed"
  | "invalid_result"
  | "verification_failed"
  | "reconcile_failed"
  | "emergency_stop"
  | "question_limit"
  | "size_conflict"
  | "repository_config_invalid";

export const BLOCK_REASONS: Readonly<Record<BlockReasonCode, string>> = {
  workflow_blocked: "The workflow stopped and asked for a human; see the Issue comment",
  workflow_failed: "The workflow failed; see the Issue comment",
  retry_exhausted: "Runner retry limit exhausted",
  task_limit_exhausted: "Task budget or wall-clock limit exhausted",
  launch_failed: "The runner could not be launched",
  invalid_result: "The runner result was rejected",
  verification_failed: "Harness verification did not pass; the pushed branch stays on the remote",
  reconcile_failed: "The run could not be reconciled",
  emergency_stop: "Emergency stop",
  question_limit: "Question round limit exhausted",
  size_conflict: "Conflicting size labels",
  repository_config_invalid: "Repository configuration is invalid",
};

/** The Issue an event is about. */
export interface NotificationIssue {
  repository: string;
  issue_number: number;
}

interface EventBase {
  /** Stable per transition. Repeating the transition repeats the id. */
  id: string;
  occurred_at: string;
}

export type NotificationEvent =
  | (EventBase & NotificationIssue & { type: "needs_info"; run_id: string })
  | (EventBase & NotificationIssue & {
    type: "blocked";
    /** Absent when the Issue was blocked before a run was recorded (size conflict, invalid repository config, question limit). */
    run_id?: string;
    reason_code: BlockReasonCode;
    reason: string;
  })
  | (EventBase & NotificationIssue & { type: "pull_request_created"; run_id: string; pull_request_url: string })
  | (EventBase & NotificationIssue & { type: "split_proposed"; run_id: string; pull_request_url?: string })
  | (EventBase & {
    type: "emergency_stop";
    /** Set when the stop marker could not be written, so new dispatch may not be refused. */
    marker_write_failed?: true;
  })
  | (EventBase & { type: "emergency_resume" })
  | (EventBase & {
    type: "budget_cap_reached";
    /** Which cap: UTC day or month. */
    period: "daily" | "monthly";
    /** The UTC day (2026-11-30) or month (2026-11) the cap applies to. */
    period_key: string;
    /** Absent for a host-wide cap. */
    repository?: string;
    /** Set for the host's automation cap, which counts automation runs only. */
    automation?: true;
    cap_usd: number;
    /** Consumed by runs charged to the period. */
    spent_usd: number;
    /** What unfinished runs charged to the period may still spend. */
    reserved_usd: number;
  })
  | (EventBase & {
    type: "automation_discarded";
    repository: string;
    automation_id: string;
    /** Why the automation did not open its Issue this time. The trigger's data and any preflight output stay local. */
    reason: AutomationDiscardCode;
  });

export type AutomationDiscardCode = "stale_slot" | "rate_limited" | "concurrency_limited" | "budget_exhausted" | "preflight_failed";

export type NotificationEventType = NotificationEvent["type"];

export const NOTIFICATION_EVENT_TYPES: readonly NotificationEventType[] = [
  "needs_info",
  "blocked",
  "pull_request_created",
  "split_proposed",
  "emergency_stop",
  "emergency_resume",
  "budget_cap_reached",
  "automation_discarded",
];
