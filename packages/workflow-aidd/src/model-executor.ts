import type { ExecutionMetadata } from "@aidd-autopilot/contracts";

export type ModelFailureKind = "authentication" | "rate_limit" | "execution";

export type ModelExecution =
  | { kind: "success"; output: string; costUsd: number; metadata?: ExecutionMetadata }
  | { kind: "failure"; failure: { kind: ModelFailureKind; message: string }; costUsd?: number; metadata?: ExecutionMetadata };

export interface ModelExecutor {
  execute(input: { phase: string; prompt: string; cwd: string; maxTurns: number; maxBudgetUsd: number }): Promise<ModelExecution>;
}
