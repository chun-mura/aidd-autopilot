import type { RunResult } from "@aidd-autopilot/contracts";
import type { LaunchedRun, RunnerLauncher } from "../../packages/core/src/index.js";

const finishedAt = "2026-07-31T00:00:00.000Z";

export function succeededResult(input: {
  runId?: string;
  branch: string;
  pr: { title: string; body: string };
}): RunResult {
  return {
    schema_version: 1,
    run_id: input.runId ?? "run-1",
    status: "succeeded",
    finished_at: finishedAt,
    artifacts: {
      branch: input.branch,
      pr_title: input.pr.title,
      pr_body: input.pr.body,
    },
  };
}

export function needsInfoResult(questions: string[], runId = "run-1"): RunResult {
  return {
    schema_version: 1,
    run_id: runId,
    status: "needs_info",
    finished_at: finishedAt,
    artifacts: { questions: JSON.stringify(questions) },
  };
}

export function retryableModelFailure(message: string, runId = "run-1"): RunResult {
  return {
    schema_version: 1,
    run_id: runId,
    status: "failed",
    finished_at: finishedAt,
    artifacts: { failure_kind: "retryable_model", message, total_cost: "0" },
  };
}

export interface FakeRunnerOptions {
  launchedRun?: LaunchedRun;
  launchError?: Error;
  collectError?: Error;
  cleanupError?: Error;
  cleanupFailures?: number;
  onCleanup?: (run: LaunchedRun) => void;
}

export class FakeRunnerLauncher implements RunnerLauncher {
  readonly launchedPaths: string[] = [];
  readonly collectedRuns: LaunchedRun[] = [];
  readonly cleanedRuns: LaunchedRun[] = [];

  constructor(
    private readonly result: unknown | ((run: LaunchedRun) => unknown),
    private readonly options: FakeRunnerOptions = {},
  ) {}

  get launches(): number {
    return this.launchedPaths.length;
  }

  async launch(requestPath: string): Promise<LaunchedRun> {
    this.launchedPaths.push(requestPath);
    if (this.options.launchError !== undefined) throw this.options.launchError;
    const inferredRunId = /\/([^/]+)\/request[.]json$/.exec(requestPath)?.[1] ?? "run-1";
    return this.options.launchedRun ?? { run_id: inferredRunId };
  }

  async collect(run: LaunchedRun): Promise<unknown> {
    this.collectedRuns.push(run);
    if (this.options.collectError !== undefined) throw this.options.collectError;
    return typeof this.result === "function" ? this.result(run) : this.result;
  }

  async cleanup(run: LaunchedRun): Promise<void> {
    this.cleanedRuns.push(run);
    this.options.onCleanup?.(run);
    if ((this.options.cleanupFailures ?? 0) > 0) {
      this.options.cleanupFailures = (this.options.cleanupFailures ?? 0) - 1;
      throw new Error("Runner cleanup failed");
    }
    if (this.options.cleanupError !== undefined) throw this.options.cleanupError;
  }
}
