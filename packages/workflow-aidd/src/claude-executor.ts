import { spawn } from "node:child_process";
import { cliResultSubtypes, cliStopReasons, type ExecutionMetadata } from "@aidd-autopilot/contracts";
import type { ModelExecution, ModelExecutionInput, ModelExecutor } from "./model-executor.js";
import type { JsonSchema } from "./phase-schemas.js";

export interface ModelCredential {
  /** Environment variable the claude process reads, e.g. CLAUDE_CODE_OAUTH_TOKEN. */
  name: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY";
  value: string;
}

export class ClaudeCodeExecutor implements ModelExecutor {
  private readonly run: (input: ModelExecutionInput) => Promise<ProcessResult>;

  constructor(options: {
    run?: (input: ModelExecutionInput) => Promise<ProcessResult>;
    /** Passed only to the claude child process. It is never placed in the workflow's own environment. */
    modelCredential?: ModelCredential;
  } = {}) {
    this.run = options.run ?? ((input) => runClaude(input, options.modelCredential));
  }

  async execute(input: ModelExecutionInput): Promise<ModelExecution> {
    let completed: ProcessResult;
    try {
      completed = await this.run(input);
    } catch (error: unknown) {
      return failure("execution", error instanceof Error ? error.message : String(error));
    }
    const combined = `${completed.stdout}\n${completed.stderr}`;
    const reportedCost = reportedCostUsd(completed.stdout);
    const metadata = executionMetadata(completed.stdout);
    if (completed.exitCode !== 0 || isClaudeError(completed.stdout)) {
      if (isAuthenticationFailure(combined)) return failure("authentication", `Claude authentication failed during ${input.phase}`, reportedCost, metadata);
      if (isRateLimitFailure(combined)) {
        return reportedCost === undefined
          ? failure("execution", `Claude rate-limit response omitted valid cost data during ${input.phase}`, undefined, metadata)
          : failure("rate_limit", `Claude rate limit reached during ${input.phase}`, reportedCost, metadata);
      }
      return failure("execution", `Claude failed during ${input.phase}: ${failureDescription(completed)}`, reportedCost, metadata);
    }

    let response: unknown;
    try {
      response = JSON.parse(completed.stdout);
    } catch {
      return failure("execution", `Claude emitted invalid JSON during ${input.phase}`);
    }
    const output = isRecord(response) ? outputText(response) : undefined;
    if (!isRecord(response) || output === undefined) {
      return failure("execution", `Claude emitted no result text during ${input.phase}`);
    }
    if (typeof response.total_cost_usd !== "number" || !Number.isFinite(response.total_cost_usd) || response.total_cost_usd < 0) {
      return failure("execution", `Claude emitted invalid cost data during ${input.phase}`);
    }
    return {
      kind: "success",
      output,
      costUsd: response.total_cost_usd,
      ...(metadata === undefined ? {} : { metadata }),
    };
  }
}

function failure(
  kind: "authentication" | "rate_limit" | "execution",
  message: string,
  costUsd?: number,
  metadata?: ExecutionMetadata,
): ModelExecution {
  return {
    kind: "failure",
    failure: { kind, message },
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Reads the model credential the runner handed over, then removes it from this process's
 * environment. Only the claude child receives it again, through its own environment block.
 */
export function takeModelCredential(environment: NodeJS.ProcessEnv): ModelCredential | undefined {
  const value = environment[WORKFLOW_MODEL_TOKEN];
  const name = environment[WORKFLOW_MODEL_ENV];
  delete environment[WORKFLOW_MODEL_TOKEN];
  delete environment[WORKFLOW_MODEL_ENV];
  if (value === undefined || value.length === 0) return undefined;
  if (name !== "CLAUDE_CODE_OAUTH_TOKEN" && name !== "ANTHROPIC_API_KEY") {
    throw new Error("Workflow model credential name is not supported");
  }
  return { name, value };
}

const WORKFLOW_MODEL_TOKEN = "AIDD_WORKFLOW_MODEL_TOKEN";
const WORKFLOW_MODEL_ENV = "AIDD_WORKFLOW_MODEL_ENV";

function runClaude(
  input: ModelExecutionInput,
  modelCredential?: ModelCredential,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const environment: NodeJS.ProcessEnv = { ...process.env };
    delete environment[WORKFLOW_MODEL_TOKEN];
    if (modelCredential !== undefined) environment[modelCredential.name] = modelCredential.value;
    const child = spawn("claude", buildClaudeArguments(input), {
      cwd: input.cwd,
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const settle = (exitCode: number | null, note = ""): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") + note });
    };
    // Resolves at the limit without waiting for "close": a process the CLI started may still hold the pipes open.
    const timer = input.timeoutMs === undefined ? undefined : setTimeout(() => {
      child.kill("SIGKILL");
      settle(null, `\nClaude was stopped after ${input.timeoutMs} ms`);
    }, input.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { stdout.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr.push(chunk); });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (exitCode) => { settle(exitCode); });
    child.stdin.end(input.prompt);
  });
}

export function buildClaudeArguments(input: { maxTurns: number; maxBudgetUsd: number; jsonSchema: JsonSchema; readOnly?: boolean; knowledgeTools?: boolean }): string[] {
  if (!Number.isFinite(input.maxBudgetUsd) || input.maxBudgetUsd <= 0) {
    throw new Error("Claude max budget must be positive");
  }
  // A read-only phase gets no Write, Edit, Skill, or Agent. Bash stays for `git diff`, so the workflow's HEAD
  // and tree comparison after the phase remains the real guard.
  // The knowledge phase needs Skill to run aidd:knowledge-proposal and nothing that writes, runs a command, or starts an agent.
  const tools = input.knowledgeTools === true
    ? ["--tools", "Read,Glob,Grep,Skill", "--allowedTools", "Read,Glob,Grep"]
    : input.readOnly === true
    ? ["--tools", "Read,Glob,Grep,Bash", "--allowedTools", "Read,Glob,Grep,Bash"]
    : ["--tools", "Read,Write,Edit,Glob,Grep,Bash,Skill,Agent", "--allowedTools", "Read,Write,Edit,Glob,Grep,Bash"];
  return [
    "-p", "--output-format", "json",
    // The schema is one argv element, never shell-split. The artifact comes back as structured_output.
    "--json-schema", JSON.stringify(input.jsonSchema),
    "--max-turns", String(input.maxTurns),
    "--max-budget-usd", String(input.maxBudgetUsd),
    "--permission-mode", "acceptEdits",
    // --allowedTools only skips permission prompts; it does not limit which tools exist. --tools does.
    // Skill and Agent stay available because the phase prompts run plugin skills and the reviewer agent.
    ...tools,
    "--disallowedTools", "WebFetch,WebSearch",
    // No MCP server may be attached: the workflow has no connector, browser, or network tool.
    "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}",
    "--no-session-persistence",
  ];
}

/**
 * Prefers the schema-conforming object the CLI returns in structured_output, serialized for the
 * workflow's parser. Falls back to the result text when structured_output is not an object.
 */
function outputText(response: Record<string, unknown>): string | undefined {
  if (isRecord(response.structured_output)) return JSON.stringify(response.structured_output);
  return typeof response.result === "string" ? response.result : undefined;
}

function isClaudeError(stdout: string): boolean {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isRecord(parsed) && parsed.is_error === true;
  } catch {
    return false;
  }
}

function reportedCostUsd(stdout: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!isRecord(parsed) || typeof parsed.total_cost_usd !== "number"
      || !Number.isFinite(parsed.total_cost_usd) || parsed.total_cost_usd < 0) return undefined;
    return parsed.total_cost_usd;
  } catch {
    return undefined;
  }
}

/**
 * Keeps only termination fields the workflow can report: subtype and stop reason are mapped onto
 * known values and anything else becomes "other", so no model-written text reaches the event log.
 */
function executionMetadata(stdout: string): ExecutionMetadata | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const metadata: ExecutionMetadata = {};
  if (typeof parsed.subtype === "string") metadata.subtype = oneOf(parsed.subtype, cliResultSubtypes, "other");
  if (typeof parsed.num_turns === "number" && Number.isInteger(parsed.num_turns) && parsed.num_turns >= 0) {
    metadata.num_turns = parsed.num_turns;
  }
  if (typeof parsed.is_error === "boolean") metadata.is_error = parsed.is_error;
  if (typeof parsed.stop_reason === "string") metadata.stop_reason = oneOf(parsed.stop_reason, cliStopReasons, "other");
  return Object.keys(metadata).length === 0 ? undefined : metadata;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function isAuthenticationFailure(value: string): boolean {
  return /authentication_error|authentication|unauthorized|(^|[^0-9])401([^0-9]|$)|invalid[^\w]*api[^\w]*key|oauth[^\w]*token|CLAUDE_CODE_OAUTH/i.test(value);
}

function isRateLimitFailure(value: string): boolean {
  return /rate_limit|rate\s+limit|(^|[^0-9])429([^0-9]|$)|overloaded_error|overloaded/i.test(value);
}

function failureDescription(result: ProcessResult): string {
  return result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
