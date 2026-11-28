export type ModelFailureKind = "authentication" | "rate_limit" | "execution";

export type ModelExecution =
  | { kind: "success"; output: string; costUsd: number }
  | { kind: "failure"; failure: { kind: ModelFailureKind; message: string }; costUsd?: number };

export interface ModelExecutor {
  execute(input: { phase: string; prompt: string; cwd: string; maxTurns: number; maxBudgetUsd: number }): Promise<ModelExecution>;
}
