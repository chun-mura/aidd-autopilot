import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { acquireAdvisoryGate } from "./process-lock.js";

// A run is owned by the one worker process that holds its run lock: a flock(2) on
// `<mode>/locks/<run_id>.lock`. The kernel drops the lock when that process exits or dies, so a free run
// lock always means no worker is advancing the run, and the next tick may adopt it. No PID, token, or
// stale-age check is involved.

const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** Set in the environment of a spawned worker, so only a worker started by a tick reports over IPC. */
export const WORKER_HANDSHAKE_ENVIRONMENT = "AIDD_AUTOPILOT_WORKER_HANDSHAKE";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;

export type WorkerHandshake = "ready" | "busy";

export function assertRunId(runId: string): void {
  if (!SAFE_RUN_ID.test(runId)) throw new Error(`Invalid run id: ${JSON.stringify(runId)}`);
}

/** The lock and log directories sit next to the mode's `runs` directory. */
export function runLockPath(stateDirectory: string, runId: string): string {
  assertRunId(runId);
  return join(dirname(stateDirectory), "locks", `${runId}.lock`);
}

export function workerLogPath(stateDirectory: string, runId: string): string {
  assertRunId(runId);
  return join(dirname(stateDirectory), "logs", `${runId}.log`);
}

/** Runs action while holding the run lock, or returns `acquired: false` at once when another process holds it. */
export async function withRunLock<T>(
  path: string,
  action: () => Promise<T>,
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  await ensureOwnerOnlyDirectory(dirname(path));
  const lock = await acquireAdvisoryGate(path);
  if (lock === undefined) return { acquired: false };
  try {
    return { acquired: true, value: await action() };
  } finally {
    await lock.close();
  }
}

/** True while a live process holds the run lock. */
export async function isRunLockHeld(path: string): Promise<boolean> {
  const probe = await withRunLock(path, async () => undefined);
  return !probe.acquired;
}

/**
 * Starts `argv` as a detached worker (its own session, so the scheduler that started the tick does not
 * kill it with the tick) with stdout and stderr appended to `logPath`, and waits until the worker reports
 * over IPC that it holds its run lock ("ready") or that another worker does ("busy"). A worker that exits
 * or stays silent past the timeout is killed and reported as an error; the run is adopted by a later tick.
 */
export async function spawnDetachedWorker(input: {
  argv: [string, ...string[]];
  logPath: string;
  environment: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<WorkerHandshake> {
  await ensureOwnerOnlyDirectory(dirname(input.logPath));
  const log = await open(input.logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    const [command, ...arguments_] = input.argv;
    const child = spawn(command, arguments_, {
      detached: true,
      stdio: ["ignore", log.fd, log.fd, "ipc"],
      env: { ...input.environment, [WORKER_HANDSHAKE_ENVIRONMENT]: "1" },
    });
    try {
      return await new Promise<WorkerHandshake>((resolveHandshake, reject) => {
        const timer = setTimeout(() => reject(new Error(`worker did not report within ${input.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS} ms`)), input.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
        const settle = (outcome: () => void): void => {
          clearTimeout(timer);
          child.removeAllListeners("message");
          child.removeAllListeners("disconnect");
          child.removeAllListeners("error");
          outcome();
        };
        child.once("error", (error) => settle(() => reject(error)));
        // The channel closes only after every message sent on it was delivered, so a worker that reported
        // and then exited is never mistaken for one that died silently.
        child.once("disconnect", () => settle(() => reject(new Error("worker exited before it reported"))));
        child.on("message", (message: unknown) => {
          if (message === "ready" || message === "busy") settle(() => resolveHandshake(message));
        });
      });
    } catch (error: unknown) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      throw error;
    } finally {
      if (child.connected) child.disconnect();
      child.unref();
    }
  } finally {
    await log.close();
  }
}

/** Reports the handshake to the tick that spawned this worker, then drops the IPC channel. No-op otherwise. */
export async function reportWorkerHandshake(state: WorkerHandshake): Promise<void> {
  const send = process.send?.bind(process);
  if (process.env[WORKER_HANDSHAKE_ENVIRONMENT] !== "1" || send === undefined) return;
  await new Promise<void>((resolveSent) => {
    send(state, undefined, undefined, () => resolveSent());
  });
  process.disconnect?.();
}

async function ensureOwnerOnlyDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}
