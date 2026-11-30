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
  /**
   * The phase must not change the workspace. An executor that can withhold editing tools does so; the workflow
   * still compares HEAD and the tree afterwards, which is the guard that holds whatever the executor does.
   */
  readOnly?: boolean;
  /** The knowledge phase's read-only tool set: read tools and Skill (to run aidd:knowledge-proposal), no Bash. */
  knowledgeTools?: boolean;
  /**
   * Wall-clock limit for the phase in milliseconds. An executor that can stop the model does so when it passes
   * and reports an execution failure. Only the optional knowledge phase sets it.
   */
  timeoutMs?: number;
}

export interface ModelExecutor {
  execute(input: ModelExecutionInput): Promise<ModelExecution>;
}
