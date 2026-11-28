import { execFile, type ChildProcess } from "node:child_process";
import { PermanentRunnerError } from "@aidd-autopilot/core";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandInvocation {
  command: string;
  arguments: readonly string[];
  environment?: Readonly<Record<string, string>>;
  workingDirectory?: string;
  /** Written to the process's stdin and then closed. Used only for secret envelopes. */
  input?: string;
}

export interface CommandRunner {
  run(invocation: CommandInvocation): Promise<CommandResult>;
}

/**
 * The container runtime binary is missing or not executable. Retrying cannot fix that, so it is
 * a permanent failure. It is never reported as an ordinary nonzero exit.
 */
export class RuntimeUnavailableError extends PermanentRunnerError {
  constructor(command: string) {
    super(`Container runtime is not available: ${command}`);
    this.name = "RuntimeUnavailableError";
  }
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export class ExecFileCommandRunner implements CommandRunner {
  run(invocation: CommandInvocation): Promise<CommandResult> {
    return new Promise((resolveResult, rejectResult) => {
      const child: ChildProcess = execFile(invocation.command, [...invocation.arguments], {
        env: invocation.environment === undefined ? undefined : { ...invocation.environment },
        cwd: invocation.workingDirectory,
        maxBuffer: MAX_OUTPUT_BYTES,
      }, (error, stdout, stderr) => {
        if (error !== null && typeof error.code === "string" && error.syscall?.startsWith("spawn") === true) {
          rejectResult(new RuntimeUnavailableError(invocation.command));
          return;
        }
        resolveResult({
          exitCode: exitCodeOf(error),
          stdout,
          stderr,
        });
      });
      // The secret envelope is the only stdin content. A child that exits early closes the pipe;
      // the resulting EPIPE is not an error for the caller, because the exit code reports it.
      child.stdin?.on("error", () => undefined);
      if (invocation.input !== undefined) child.stdin?.end(invocation.input);
      else child.stdin?.end();
    });
  }
}

function exitCodeOf(error: Error | null): number {
  if (error === null) return 0;
  const { code, signal } = error as { code?: unknown; signal?: unknown };
  if (typeof code === "number") return code;
  // Killed by a signal: report a failure code that cannot be mistaken for success.
  return signal === undefined || signal === null ? 1 : 128;
}

/** Only the variables the Docker CLI needs to find its daemon. Everything else stays out. */
export function dockerHostEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = [
    "PATH",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
  ];
  return Object.fromEntries(allowed.flatMap((name) => {
    const value = environment[name];
    return value === undefined ? [] : [[name, value]];
  }));
}
