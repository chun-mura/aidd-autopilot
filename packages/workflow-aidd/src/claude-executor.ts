import { spawn } from "node:child_process";
import type { ModelExecution, ModelExecutor } from "./model-executor.js";

export class ClaudeCodeExecutor implements ModelExecutor {
  async execute(input: { phase: string; prompt: string; cwd: string; maxTurns: number }): Promise<ModelExecution> {
    let completed: ProcessResult;
    try {
      completed = await runClaude(input);
    } catch (error: unknown) {
      return failure("execution", error instanceof Error ? error.message : String(error));
    }
    const combined = `${completed.stdout}\n${completed.stderr}`;
    if (completed.exitCode !== 0 || isClaudeError(completed.stdout)) {
      if (isAuthenticationFailure(combined)) return failure("authentication", `Claude authentication failed during ${input.phase}`);
      if (isRateLimitFailure(combined)) return failure("rate_limit", `Claude rate limit reached during ${input.phase}`);
      return failure("execution", `Claude failed during ${input.phase}: ${failureDescription(completed)}`);
    }

    let response: unknown;
    try {
      response = JSON.parse(completed.stdout);
    } catch {
      return failure("execution", `Claude emitted invalid JSON during ${input.phase}`);
    }
    if (!isRecord(response) || typeof response.result !== "string") {
      return failure("execution", `Claude emitted no result text during ${input.phase}`);
    }
    return { kind: "success", output: response.result };
  }
}

function failure(kind: "authentication" | "rate_limit" | "execution", message: string): ModelExecution {
  return { kind: "failure", failure: { kind, message } };
}

interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runClaude(input: { prompt: string; cwd: string; maxTurns: number }): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", "--output-format", "json", "--max-turns", String(input.maxTurns)], {
      cwd: input.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => { stdout.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr.push(chunk); });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({ exitCode, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
    child.stdin.end(input.prompt);
  });
}

function isClaudeError(stdout: string): boolean {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isRecord(parsed) && parsed.is_error === true;
  } catch {
    return false;
  }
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
