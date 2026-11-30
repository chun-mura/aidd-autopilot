import type { ExecutionMetadata } from "@aidd-autopilot/contracts";
import type { JsonSchema } from "./phase-schemas.js";

export type ModelFailureKind = "authentication" | "rate_limit" | "execution";

export type ModelExecution =
  | { kind: "success"; output: string; costUsd: number; metadata?: ExecutionMetadata }
  | { kind: "failure"; failure: { kind: ModelFailureKind; message: string }; costUsd?: number; metadata?: ExecutionMetadata };

export interface ModelExecutionInput {
  phase: string;
  prompt: string;
  cwd: string;
  maxTurns: number;
  maxBudgetUsd: number;
  /** Schema the phase artifact must match. The model executor asks the model to return a conforming object. */
  jsonSchema: JsonSchema;
  /** Only read tools (and Skill) are available, so the phase cannot edit files or run commands. */
  readOnly?: boolean;
}

export interface ModelExecutor {
  execute(input: ModelExecutionInput): Promise<ModelExecution>;
}
