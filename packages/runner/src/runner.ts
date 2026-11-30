import { spawn } from "node:child_process";
import { access, readFile, realpath, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import {
  KNOWLEDGE_BUNDLE_FILE,
  knowledgeBranchFor,
  validateRunEvent,
  validateRunRequest,
  validateRunResult,
  type RunRequest,
  type RunResult,
} from "@aidd-autopilot/contracts";
import { createRunnerArtifactSession } from "./artifact-store.js";
import { BranchBundleError, createBranchBundle } from "./branch-bundle.js";
import { BUNDLE_FILE } from "./ingest.js";

const MAXIMUM_PROTOCOL_LINE_BYTES = 1024 * 1024;
const WORKFLOW_ARGV0 = "aidd-autopilot-workflow";

export type WorkflowRunRequest = Omit<RunRequest, "workspace"> & {
  workspace: Omit<RunRequest["workspace"], "artifact_dir">;
};

export interface WorkflowProcess {
  command: string;
  arguments?: readonly string[];
  environment?: NodeJS.ProcessEnv;
  workingDirectory?: string;
}

export type RunnerFailureCode =
  | "invalid_workflow_result"
  | "workflow_process_failed"
  | "workflow_protocol_error";

export interface RunnerFailure {
  code: RunnerFailureCode;
  errors: string[];
}

export type RunnerExecutionResult = RunResult & { failure?: RunnerFailure };

export interface RunnerDependencies {
  now?: () => Date;
  artifactDirectory?: string;
  workflowIdentity?: { uid: number; gid: number };
  /**
   * Base commit of the prepared workspace. When set, the runner writes a branch bundle of
   * the workflow's commits into the artifact directory before it finalizes the result.
   */
  baseSha?: string;
}

export class InvalidRunRequestError extends Error {
  readonly code = "invalid_request";

  constructor(readonly errors: string[]) {
    super(`Invalid run request: ${errors.join("; ")}`);
    this.name = "InvalidRunRequestError";
  }
}

class WorkflowProtocolError extends Error {
  constructor(
    message: string,
    readonly failureCode: Extract<RunnerFailureCode, "invalid_workflow_result" | "workflow_protocol_error"> = "workflow_protocol_error",
  ) {
    super(message);
    this.name = "WorkflowProtocolError";
  }
}

interface ProcessCompletion {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

interface ProtocolState {
  result?: RunResult;
}

export class Runner {
  private readonly now: () => Date;

  constructor(
    private readonly workflow: WorkflowProcess,
    private readonly dependencies: RunnerDependencies = {},
  ) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async execute(requestPath: string): Promise<RunnerExecutionResult> {
    const request = await this.readRequest(requestPath);
    const artifactDirectory = this.dependencies.artifactDirectory ?? request.workspace.artifact_dir;
    const artifactSession = await createRunnerArtifactSession(artifactDirectory);
    const execution = await this.executeWorkflow(request, artifactDirectory, artifactSession.eventWriter.appendEvent);

    const finalized = execution.failure === undefined
      ? execution.result
      : this.blockedResult(request.run_id, execution.failure.code);
    const bundled = await this.withBranchBundle(request, artifactDirectory, finalized);
    const committed = await artifactSession.finalize(bundled);
    return execution.failure === undefined
      ? committed.result
      : { ...committed.result, failure: execution.failure };
  }

  /**
   * Writes the workflow's commits as a bundle. A succeeded or split_proposed result without a commit
   * cannot be published, so it is changed to blocked here instead of reaching the host as is. A
   * no_changes result must have no commit; one that has commits is blocked, and its bundle is kept
   * only as evidence (a blocked follow-up is never published).
   */
  private async withBranchBundle(request: RunRequest, artifactDirectory: string, result: RunResult): Promise<RunResult> {
    const baseSha = this.dependencies.baseSha;
    const workspace = this.workflow.workingDirectory ?? request.workspace.working_dir;
    if (baseSha === undefined || workspace === undefined) return result;
    try {
      await createBranchBundle({
        workspace,
        baseSha,
        branch: request.workspace.branch,
        outFile: join(artifactDirectory, BUNDLE_FILE),
      });
      if (result.status === "no_changes") {
        return { ...result, status: "blocked", artifacts: { ...result.artifacts, failure_code: "no_changes_with_commits" } };
      }
      return await this.withKnowledgeBundle(request, artifactDirectory, workspace, baseSha, result);
    } catch (error: unknown) {
      const zeroCommits = error instanceof BranchBundleError && error.code === "zero-commits";
      if (result.status === "no_changes" && zeroCommits) return result;
      if (result.status !== "succeeded" && result.status !== "split_proposed" && result.status !== "no_changes") return result;
      const failureCode = zeroCommits ? "no_branch_commits" : "branch_bundle_failed";
      return {
        ...result,
        status: "blocked",
        artifacts: { ...result.artifacts, failure_code: failureCode },
      };
    }
  }

  /**
   * Writes the knowledge branch's thin bundle (Issue #30) next to branch.bundle. Only a succeeded result that names the
   * branch derived from its work branch gets one. A failure drops the proposal and leaves the run's result as it is.
   */
  private async withKnowledgeBundle(
    request: RunRequest,
    artifactDirectory: string,
    workspace: string,
    baseSha: string,
    result: RunResult,
  ): Promise<RunResult> {
    const named = result.artifacts.knowledge_branch;
    if (named === undefined) return result;
    const { knowledge_branch: _named, ...artifacts } = result.artifacts;
    const expected = knowledgeBranchFor(request.workspace.branch);
    if (result.status !== "succeeded" || request.knowledge?.enabled !== true || named !== expected) {
      return { ...result, artifacts: { ...artifacts, knowledge_rejected: "unexpected-branch" } };
    }
    try {
      await createBranchBundle({ workspace, baseSha, branch: expected, outFile: join(artifactDirectory, KNOWLEDGE_BUNDLE_FILE), mode: "knowledge" });
      return result;
    } catch {
      await rm(join(artifactDirectory, KNOWLEDGE_BUNDLE_FILE), { force: true });
      return { ...result, artifacts: { ...artifacts, knowledge_rejected: "bundle-failed" } };
    }
  }

  private async executeWorkflow(
    request: RunRequest,
    artifactRoot: string,
    appendEvent: (event: unknown) => Promise<void>,
  ): Promise<{ result: RunResult; failure?: RunnerFailure }> {
    const artifactDirectory = await realpath(artifactRoot);
    const configuredWorkingDirectory = this.workflow.workingDirectory
      ?? request.workspace.working_dir
      ?? process.cwd();
    const canonicalWorkingDirectory = await realpath(configuredWorkingDirectory).catch(() => {
      return resolve(configuredWorkingDirectory);
    });
    const workingDirectory = pathIsAtOrBelow(canonicalWorkingDirectory, artifactDirectory)
      ? parse(artifactDirectory).root
      : configuredWorkingDirectory;
    const artifactReferences = [resolve(request.workspace.artifact_dir), resolve(artifactRoot), artifactDirectory];
    const workflowEnvironment = environmentWithoutArtifact(
      this.workflow.environment ?? process.env,
      artifactReferences,
    );
    const canonicalCommand = await canonicalExecutablePath(
      this.workflow.command,
      canonicalWorkingDirectory,
      workflowEnvironment,
    );
    if (canonicalCommand === undefined) {
      throw new Error("Workflow command must resolve to an executable canonical path");
    }
    if (
      containsArtifactReference(this.workflow.command, artifactReferences)
      || pathIsAtOrBelow(canonicalCommand, artifactDirectory)
    ) {
      throw new Error("Workflow command must not reference the artifact root");
    }
    const workflowArguments = (this.workflow.arguments ?? []).filter((argument) => {
      return !containsArtifactReference(argument, artifactReferences);
    });
    const identity = this.dependencies.workflowIdentity;
    if (identity !== undefined && typeof process.geteuid === "function" && identity.uid === process.geteuid()) {
      throw new Error("Workflow must run as a distinct OS user from the artifact finalizer");
    }
    const child = spawn(canonicalCommand, [...workflowArguments], {
      argv0: WORKFLOW_ARGV0,
      cwd: workingDirectory,
      env: workflowEnvironment,
      stdio: ["pipe", "pipe", "pipe"],
      ...(identity === undefined ? {} : { uid: identity.uid, gid: identity.gid }),
    });
    child.stderr.resume();

    const completion = new Promise<ProcessCompletion>((resolveCompletion) => {
      let settled = false;
      child.once("error", (error) => {
        if (!settled) {
          settled = true;
          resolveCompletion({ exitCode: null, signal: null, error });
        }
      });
      child.once("close", (exitCode, signal) => {
        child.stdout.destroy();
        if (!settled) {
          settled = true;
          resolveCompletion({ exitCode, signal });
        }
      });
    });

    child.stdin.on("error", () => undefined);
    child.stdin.end(`${JSON.stringify(workflowRequest(request))}\n`);

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      child.stdout.destroy();
    }, request.limits.max_wall_clock_seconds * 1000);
    timeout.unref();

    const state: ProtocolState = {};
    let failure: RunnerFailure | undefined;
    try {
      await this.consumeProtocol(child.stdout, request.run_id, state, appendEvent);
    } catch (error: unknown) {
      if (timedOut) {
        // The forced stdout close may reject the async iterator; timeout classification wins.
      } else if (!(error instanceof WorkflowProtocolError)) {
        child.kill("SIGKILL");
        child.stdout.destroy();
        await completion;
        clearTimeout(timeout);
        throw error;
      } else {
        failure = {
          code: error.failureCode,
          errors: [error.message],
        };
        child.kill("SIGKILL");
        child.stdout.destroy();
      }
    }

    const completed = await completion;
    clearTimeout(timeout);
    if (failure === undefined && timedOut) {
      failure = {
        code: "workflow_process_failed",
        errors: [`Workflow exceeded max_wall_clock_seconds (${request.limits.max_wall_clock_seconds})`],
      };
    }
    if (failure === undefined && completed.error !== undefined) {
      failure = { code: "workflow_process_failed", errors: [completed.error.message] };
    }
    if (failure === undefined && completed.exitCode !== 0) {
      const termination = completed.signal === null
        ? `exit code ${String(completed.exitCode)}`
        : `signal ${completed.signal}`;
      failure = { code: "workflow_process_failed", errors: [`Workflow exited with ${termination}`] };
    }
    if (failure === undefined && state.result === undefined) {
      failure = { code: "workflow_protocol_error", errors: ["Workflow exited without a result message"] };
    }

    return {
      result: state.result ?? this.blockedResult(request.run_id, failure?.code ?? "workflow_protocol_error"),
      ...(failure === undefined ? {} : { failure }),
    };
  }

  private async consumeProtocol(
    stdout: NodeJS.ReadableStream,
    runId: string,
    state: ProtocolState,
    appendEvent: (event: unknown) => Promise<void>,
  ): Promise<void> {
    let buffered = Buffer.alloc(0);
    for await (const rawChunk of stdout) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as string);
      buffered = Buffer.concat([buffered, chunk]);
      const firstNewline = buffered.indexOf(0x0a);
      if (
        (firstNewline < 0 && buffered.length > MAXIMUM_PROTOCOL_LINE_BYTES)
        || firstNewline > MAXIMUM_PROTOCOL_LINE_BYTES
      ) {
        throw new WorkflowProtocolError("Workflow protocol line exceeds 1 MiB");
      }

      let newline = buffered.indexOf(0x0a);
      while (newline >= 0) {
        const line = buffered.subarray(0, newline);
        buffered = buffered.subarray(newline + 1);
        await this.consumeProtocolLine(line.toString("utf8"), runId, state, appendEvent);
        newline = buffered.indexOf(0x0a);
      }
    }

    if (buffered.length > 0) {
      if (buffered.length > MAXIMUM_PROTOCOL_LINE_BYTES) {
        throw new WorkflowProtocolError("Workflow protocol line exceeds 1 MiB");
      }
      await this.consumeProtocolLine(buffered.toString("utf8"), runId, state, appendEvent);
    }
  }

  private async consumeProtocolLine(
    line: string,
    runId: string,
    state: ProtocolState,
    appendEvent: (event: unknown) => Promise<void>,
  ): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      throw new WorkflowProtocolError("Workflow emitted non-JSON output");
    }
    if (!isProtocolMessage(message)) {
      throw new WorkflowProtocolError("Workflow emitted an invalid protocol message");
    }
    if (state.result !== undefined) {
      throw new WorkflowProtocolError("Workflow emitted output after its final result");
    }

    if (message.kind === "event") {
      const validated = validateRunEvent(message.payload);
      if (!validated.ok) {
        throw new WorkflowProtocolError(`Invalid workflow event: ${validated.errors.join("; ")}`);
      }
      if (validated.value.run_id !== runId) {
        throw new WorkflowProtocolError(`Workflow event run_id must equal request run_id ${runId}`);
      }
      await appendEvent(validated.value);
      return;
    }

    const validated = validateRunResult(message.payload);
    if (!validated.ok) {
      throw new WorkflowProtocolError(
        `Invalid workflow result: ${validated.errors.join("; ")}`,
        "invalid_workflow_result",
      );
    }
    if (validated.value.run_id !== runId) {
      throw new WorkflowProtocolError(
        `Invalid workflow result: /run_id must equal request run_id ${runId}`,
        "invalid_workflow_result",
      );
    }
    state.result = validated.value;
  }

  private blockedResult(runId: string, failureCode: RunnerFailureCode): RunResult {
    return {
      schema_version: 1,
      run_id: runId,
      status: "blocked",
      finished_at: this.now().toISOString(),
      artifacts: { failure_code: failureCode },
    };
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
    if (this.dependencies.artifactDirectory === undefined
      && resolve(validated.value.workspace.artifact_dir) !== resolve(dirname(requestPath))) {
      throw new InvalidRunRequestError(["/workspace/artifact_dir must contain request.json"]);
    }
    const declaredArtifactRoot = resolve(validated.value.workspace.artifact_dir);
    const effectiveArtifactRoot = this.dependencies.artifactDirectory ?? validated.value.workspace.artifact_dir;
    const canonicalArtifactRoot = await realpath(effectiveArtifactRoot).catch((error: unknown) => {
      throw new InvalidRunRequestError([
        `Unable to resolve /workspace/artifact_dir: ${error instanceof Error ? error.message : "unknown error"}`,
      ]);
    });
    const artifactReferences = [...new Set([declaredArtifactRoot, canonicalArtifactRoot])];
    const requestedWorkingDirectory = validated.value.workspace.working_dir;
    if (requestedWorkingDirectory !== undefined) {
      const canonicalWorkingDirectory = await realpath(requestedWorkingDirectory).catch(() => {
        return resolve(requestedWorkingDirectory);
      });
      if (pathIsAtOrBelow(canonicalWorkingDirectory, canonicalArtifactRoot)) {
        throw new InvalidRunRequestError(["/workspace/working_dir must not be inside the artifact root"]);
      }
    }
    if (containsArtifactReferenceInValue(workflowRequest(validated.value), artifactReferences)) {
      throw new InvalidRunRequestError(["Workflow request strings must not reference the artifact root"]);
    }
    return validated.value;
  }
}

function workflowRequest(request: RunRequest): WorkflowRunRequest {
  const { artifact_dir: _artifactDirectory, ...workspace } = request.workspace;
  return { ...request, workspace };
}

function isProtocolMessage(value: unknown): value is {
  protocol_version: 1;
  kind: "event" | "result";
  payload: unknown;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return keys.length === 3
    && keys[0] === "kind"
    && keys[1] === "payload"
    && keys[2] === "protocol_version"
    && record.protocol_version === 1
    && (record.kind === "event" || record.kind === "result");
}

function environmentWithoutArtifact(
  environment: NodeJS.ProcessEnv,
  artifactDirectories: readonly string[],
): NodeJS.ProcessEnv {
  for (const [key, value] of Object.entries(environment)) {
    if (
      containsArtifactReference(key, artifactDirectories)
      || (value !== undefined && containsArtifactReference(value, artifactDirectories))
    ) {
      throw new Error("Workflow environment must not reference the artifact root");
    }
  }
  return { ...environment };
}

function containsArtifactReference(value: string, artifactDirectories: readonly string[]): boolean {
  return artifactDirectories.some((directory) => value.includes(directory));
}

function containsArtifactReferenceInValue(value: unknown, artifactDirectories: readonly string[]): boolean {
  if (typeof value === "string") return containsArtifactReference(value, artifactDirectories);
  if (Array.isArray(value)) {
    return value.some((entry) => containsArtifactReferenceInValue(entry, artifactDirectories));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((entry) => containsArtifactReferenceInValue(entry, artifactDirectories));
  }
  return false;
}

async function canonicalExecutablePath(
  command: string,
  workingDirectory: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (isAbsolute(command) || command.includes("/")) {
    const commandPath = isAbsolute(command) ? command : resolve(workingDirectory, command);
    return realpath(commandPath).catch(() => undefined);
  }

  for (const pathEntry of (environment.PATH ?? "").split(delimiter)) {
    const candidate = resolve(pathEntry.length === 0 ? workingDirectory : pathEntry, command);
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Continue searching PATH.
    }
  }
  return undefined;
}

function pathIsAtOrBelow(candidate: string, parent: string): boolean {
  const relativePath = relative(parent, candidate);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}
