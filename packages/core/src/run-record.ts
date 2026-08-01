import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";

export type RunState =
  | "queued"
  | "starting"
  | "running"
  | "retry_wait"
  | "collecting"
  | "succeeded"
  | "needs_info"
  | "blocked"
  | "failed";

export interface WorkflowRef {
  id: string;
  version: string;
}

export interface RunRecord {
  run_id: string;
  state: RunState;
  state_changed_at: string;
  attempt: number;
  workflow: WorkflowRef;
  runner_image_digest: string;
  adapter_versions: Record<string, string>;
  request?: RunRequest;
  execution_ids?: string[];
  started_at?: string;
  task_limits?: RunRequest["limits"];
  consumed_usd?: number;
  result?: RunResult;
  pull_request_url?: string;
  runner_cleanup_completed?: boolean;
}

export interface RunStore {
  load(runId: string): Promise<RunRecord | undefined>;
  save(record: RunRecord): Promise<void>;
}
