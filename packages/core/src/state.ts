import type { RunState, RunRecord } from "./run-record.js";

export type TransitionEvent =
  | { type: "launch_requested" }
  | { type: "runner_started" }
  | { type: "launch_recovery_failed" }
  | { type: "collection_requested" }
  | { type: "result_received"; status: Extract<RunState, "succeeded" | "needs_info" | "blocked" | "failed" | "split_proposed"> }
  | { type: "retryable_failure" };

const terminalStates: ReadonlySet<RunState> = new Set(["succeeded", "needs_info", "blocked", "failed", "split_proposed"]);

export function transition(record: RunRecord, event: TransitionEvent, now: Date): RunRecord {
  if (terminalStates.has(record.state)) {
    throw new Error(`Cannot transition terminal state ${record.state}`);
  }

  const next = nextState(record.state, event);
  if (next === undefined) {
    throw new Error(`Invalid transition from ${record.state} with ${event.type}`);
  }

  return {
    ...record,
    state: next,
    state_changed_at: now.toISOString(),
    ...(event.type === "retryable_failure" ? { attempt: record.attempt + 1 } : {}),
  };
}

function nextState(state: RunState, event: TransitionEvent): RunState | undefined {
  switch (state) {
    case "queued":
      return event.type === "launch_requested" ? "starting" : undefined;
    case "starting":
      if (event.type === "runner_started") return "running";
      if (event.type === "launch_recovery_failed") return "blocked";
      return event.type === "retryable_failure" ? "retry_wait" : undefined;
    case "running":
      if (event.type === "collection_requested") return "collecting";
      return event.type === "retryable_failure" ? "retry_wait" : undefined;
    case "retry_wait":
      return event.type === "launch_requested" ? "starting" : undefined;
    case "collecting":
      if (event.type === "result_received") return event.status;
      return event.type === "retryable_failure" ? "retry_wait" : undefined;
    case "succeeded":
    case "needs_info":
    case "blocked":
    case "failed":
    case "split_proposed":
      return undefined;
  }
}
