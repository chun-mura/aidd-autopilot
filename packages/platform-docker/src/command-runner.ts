import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { PermanentRunnerError } from "@aidd-autopilot/core";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandInvocation {
  command: string;
  /** The child's argv[0]. OrbStack's docker-tools dispatches on it, so the runtime must see the name it was declared by. */
  argv0?: string | undefined;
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
  // spawn rather than execFile: execFile ignores the argv0 option.
  run(invocation: CommandInvocation): Promise<CommandResult> {
    return new Promise((resolveResult, rejectResult) => {
      const child = spawn(invocation.command, [...invocation.arguments], {
        ...(invocation.argv0 === undefined ? {} : { argv0: invocation.argv0 }),
        env: invocation.environment === undefined ? undefined : { ...invocation.environment },
        cwd: invocation.workingDirectory,
      });
      let overflowed = false;
      const onOverflow = () => {
        overflowed = true;
        child.kill();
      };
      const stdout = collectOutput(child.stdout, onOverflow);
      const stderr = collectOutput(child.stderr, onOverflow);
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        if (isSpawnFailure(error)) rejectResult(new RuntimeUnavailableError(invocation.command));
        else resolveResult({ exitCode: 1, stdout: stdout(), stderr: stderr() });
      });
      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        // An output overflow is a failure whatever the child then exits with, as it was under execFile.
        resolveResult({ exitCode: overflowed ? 1 : exitCodeOf(code, signal), stdout: stdout(), stderr: stderr() });
      });
      // The secret envelope is the only stdin content. A child that exits early closes the pipe;
      // the resulting EPIPE is not an error for the caller, because the exit code reports it.
      child.stdin?.on("error", () => undefined);
      if (invocation.input !== undefined) child.stdin?.end(invocation.input);
      else child.stdin?.end();
    });
  }
}

function isSpawnFailure(error: Error): boolean {
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  return typeof code === "string" && typeof syscall === "string" && syscall.startsWith("spawn");
}

/**
 * Keeps at most MAX_OUTPUT_BYTES of a stream and reports the first overflow once, so the caller can stop
 * the child. Returns a reader for the kept text.
 */
function collectOutput(stream: Readable | null, onOverflow: () => void): () => string {
  const chunks: Buffer[] = [];
  let length = 0;
  let overflowed = false;
  stream?.on("data", (chunk: Buffer) => {
    if (overflowed) return;
    const room = MAX_OUTPUT_BYTES - length;
    if (chunk.length <= room) {
      chunks.push(chunk);
      length += chunk.length;
      return;
    }
    chunks.push(chunk.subarray(0, room));
    length = MAX_OUTPUT_BYTES;
    overflowed = true;
    onOverflow();
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  // Killed by a signal: report a failure code that cannot be mistaken for success.
  return signal === null ? 1 : 128;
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
