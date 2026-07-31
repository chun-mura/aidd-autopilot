import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  validateRunRequest,
  validateRunResult,
  type RunRequest,
  type RunResult,
} from "@aidd-autopilot/contracts";
import { ArtifactStore } from "./artifact-store.js";

export interface WorkflowContext {
  request: RunRequest;
  artifactStore: ArtifactStore;
}

export interface Workflow {
  run(context: WorkflowContext): Promise<unknown>;
}

export interface RunnerFailure {
  code: "invalid_workflow_result";
  errors: string[];
}

export type RunnerExecutionResult = RunResult & { failure?: RunnerFailure };

export interface RunnerDependencies {
  now?: () => Date;
}

export class InvalidRunRequestError extends Error {
  readonly code = "invalid_request";

  constructor(readonly errors: string[]) {
    super(`Invalid run request: ${errors.join("; ")}`);
    this.name = "InvalidRunRequestError";
  }
}

export class Runner {
  private readonly now: () => Date;

  constructor(
    private readonly workflow: Workflow,
    dependencies: RunnerDependencies = {},
  ) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async execute(requestPath: string): Promise<RunnerExecutionResult> {
    const request = await this.readRequest(requestPath);
    const artifactStore = new ArtifactStore(request.workspace.artifact_dir);
    await artifactStore.assertOpen();
    const untrustedResult = await this.workflow.run({ request, artifactStore });
    const validatedResult = validateRunResult(untrustedResult);

    if (!validatedResult.ok || validatedResult.value.run_id !== request.run_id) {
      const errors = validatedResult.ok
        ? [`/run_id must equal request run_id ${request.run_id}`]
        : validatedResult.errors;
      const result: RunResult = {
        schema_version: 1,
        run_id: request.run_id,
        status: "blocked",
        finished_at: this.now().toISOString(),
        artifacts: { failure_code: "invalid_workflow_result" },
      };
      await artifactStore.writeManifest();
      await artifactStore.writeResult(result);
      return { ...result, failure: { code: "invalid_workflow_result", errors } };
    }

    await artifactStore.writeManifest();
    await artifactStore.writeResult(validatedResult.value);
    return validatedResult.value;
  }

  private async readRequest(requestPath: string): Promise<RunRequest> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(requestPath, "utf8"));
    } catch (error: unknown) {
      throw new InvalidRunRequestError([error instanceof Error ? error.message : "Invalid JSON"]);
    }

    const validated = validateRunRequest(value);
    if (!validated.ok) throw new InvalidRunRequestError(validated.errors);
    if (resolve(validated.value.workspace.artifact_dir) !== resolve(dirname(requestPath))) {
      throw new InvalidRunRequestError(["/workspace/artifact_dir must contain request.json"]);
    }
    return validated.value;
  }
}
