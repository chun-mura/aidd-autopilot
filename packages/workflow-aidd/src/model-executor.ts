export type ModelFailureKind = "authentication" | "rate_limit" | "execution";

export type ModelExecution =
  | { kind: "success"; output: string }
  | { kind: "failure"; failure: { kind: ModelFailureKind; message: string } };

export interface ModelExecutor {
  execute(input: { phase: string; prompt: string; cwd: string; maxTurns: number }): Promise<ModelExecution>;
}
