import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

interface ProcessIdentity { process_started_at: string; boot_id?: string }
interface ProcessLockOwner extends Partial<ProcessIdentity> { pid: number; token: string; created_at?: string }

export interface ProcessLockOptions {
  now?: () => Date;
  processIdentity?: (pid: number) => Promise<ProcessIdentity | undefined>;
  staleAfterMs?: number;
}

export async function withProcessLock<T>(
  directory: string,
  lockName: string,
  action: () => Promise<T>,
  options: ProcessLockOptions = {},
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  const lockDirectory = join(directory, lockName);
  const token = randomUUID();
  const environment = {
    now: options.now ?? (() => new Date()),
    processIdentity: options.processIdentity ?? readProcessIdentity,
    staleAfterMs: options.staleAfterMs ?? 24 * 60 * 60 * 1000,
  };
  const identity = await environment.processIdentity(process.pid).catch(() => undefined);
  const owner: ProcessLockOwner = {
    pid: process.pid,
    token,
    created_at: environment.now().toISOString(),
    ...(identity ?? {}),
  };
  if (!await acquireProcessLock(lockDirectory, owner, environment)) return { acquired: false };
  try {
    if (!await lockIsOwned(lockDirectory, token)) return { acquired: false };
    return { acquired: true, value: await action() };
  } finally {
    await releaseProcessLock(lockDirectory, token);
  }
}

async function acquireProcessLock(
  lockDirectory: string,
  owner: ProcessLockOwner,
  environment: Required<ProcessLockOptions>,
): Promise<boolean> {
  const gated = await withAcquisitionGate(lockDirectory, async () => {
    const pendingDirectory = `${lockDirectory}.pending.${owner.token}`;
    try {
      await mkdir(pendingDirectory, { mode: 0o700 });
      await writeOwner(join(pendingDirectory, "owner.json"), owner);
      try {
        await rename(pendingDirectory, lockDirectory);
        return true;
      } catch (error: unknown) {
        if (!isErrorCode(error, "EEXIST") && !isErrorCode(error, "ENOTEMPTY")) throw error;
      }
      const existingMetadata = await lstat(lockDirectory).catch(() => undefined);
      if (existingMetadata === undefined) return false;
      const existing = await readProcessLockOwner(lockDirectory);
      if (!await processLockIsStale(lockDirectory, existing, environment)) return false;
      const quarantine = `${lockDirectory}.stale.${owner.token}`;
      try { await rename(lockDirectory, quarantine); } catch (renameError: unknown) {
        if (isErrorCode(renameError, "ENOENT") || isErrorCode(renameError, "EEXIST")) return false;
        throw renameError;
      }
      const quarantined = await readProcessLockOwner(quarantine);
      const quarantinedMetadata = await lstat(quarantine);
      if (quarantinedMetadata.dev !== existingMetadata.dev || quarantinedMetadata.ino !== existingMetadata.ino
        || (existing !== undefined && quarantined?.token !== existing.token)
        || (existing === undefined && quarantined !== undefined)) {
        try { await rename(quarantine, lockDirectory); } catch { /* A current owner will fail closed. */ }
        return false;
      }
      await rm(quarantine, { recursive: true });
      await rename(pendingDirectory, lockDirectory);
      return true;
    } finally {
      await rm(pendingDirectory, { recursive: true, force: true });
    }
  });
  return gated.acquired && gated.value;
}

async function withAcquisitionGate<T>(
  lockDirectory: string,
  action: () => Promise<T>,
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  const gate = await acquireAdvisoryGate(`${lockDirectory}.acquire.lock`);
  if (gate === undefined) return { acquired: false };
  try {
    return { acquired: true, value: await action() };
  } finally {
    await gate.close();
  }
}

// Both helpers take flock(2) on the descriptor they inherit. The lock belongs to the open file
// description, which this process keeps open, so it is held until this process closes the gate or dies.
// EX_TEMPFAIL (75) is the busy status for both: BSD lockf with -t 0, util-linux flock with -E 75.
const GATE_BUSY_EXIT_CODE = 75;
const GATE_HELPERS: Partial<Record<NodeJS.Platform, { command: string; arguments_: string[] }>> = {
  darwin: { command: "/usr/bin/lockf", arguments_: ["-s", "-t", "0", "3"] },
  linux: { command: "/usr/bin/flock", arguments_: ["-n", "-E", String(GATE_BUSY_EXIT_CODE), "3"] },
};

export async function acquireAdvisoryGate(path: string): Promise<FileHandle | undefined> {
  const helper = GATE_HELPERS[process.platform];
  if (helper === undefined) throw new Error(`Process lock has no advisory gate helper on ${process.platform}`);
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const child = spawn(helper.command, helper.arguments_, {
    stdio: ["ignore", "ignore", "ignore", file.fd],
  });
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code ?? 1));
  }).catch(async (error: unknown) => {
    await file.close();
    throw error;
  });
  if (exitCode === 0) return file;
  await file.close();
  if (exitCode === GATE_BUSY_EXIT_CODE) return undefined;
  throw new Error(`Process lock advisory gate failed with exit code ${exitCode}`);
}

async function releaseProcessLock(lockDirectory: string, token: string): Promise<void> {
  if (!await lockIsOwned(lockDirectory, token)) return;
  const quarantine = `${lockDirectory}.release.${token}`;
  try { await rename(lockDirectory, quarantine); } catch (error: unknown) {
    if (isErrorCode(error, "ENOENT")) return;
    throw error;
  }
  if ((await readProcessLockOwner(quarantine))?.token === token) await rm(quarantine, { recursive: true });
  else {
    try { await rename(quarantine, lockDirectory); } catch { /* Preserve the unexpected owner where possible. */ }
  }
}

async function lockIsOwned(lockDirectory: string, token: string): Promise<boolean> {
  return (await readProcessLockOwner(lockDirectory))?.token === token;
}

async function readProcessLockOwner(lockDirectory: string): Promise<ProcessLockOwner | undefined> {
  return readOwnerFile(join(lockDirectory, "owner.json"));
}

async function readOwnerFile(path: string): Promise<ProcessLockOwner | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof value !== "object" || value === null) return undefined;
    const owner = value as Record<string, unknown>;
    if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== "string") return undefined;
    if ((owner.created_at !== undefined && typeof owner.created_at !== "string")
      || (owner.process_started_at !== undefined && typeof owner.process_started_at !== "string")
      || (owner.boot_id !== undefined && typeof owner.boot_id !== "string")) return undefined;
    return {
      pid: owner.pid,
      token: owner.token,
      ...(typeof owner.created_at === "string" ? { created_at: owner.created_at } : {}),
      ...(typeof owner.process_started_at === "string" ? { process_started_at: owner.process_started_at } : {}),
      ...(typeof owner.boot_id === "string" ? { boot_id: owner.boot_id } : {}),
    };
  } catch (error: unknown) {
    if (isErrorCode(error, "ENOENT") || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function processLockIsStale(
  lockDirectory: string,
  owner: ProcessLockOwner | undefined,
  environment: Required<ProcessLockOptions>,
  fallbackLockTime?: number,
): Promise<boolean> {
  if (owner !== undefined && !processIsAlive(owner.pid)) return true;
  if (owner !== undefined) {
    if (owner.process_started_at === undefined) {
      if (owner.created_at !== undefined) return false;
      const lockTime = fallbackLockTime ?? (await lstat(lockDirectory)).mtimeMs;
      return environment.now().getTime() - lockTime >= environment.staleAfterMs;
    }
    const current = await environment.processIdentity(owner.pid).catch(() => undefined);
    if (current === undefined) return false;
    if (current.process_started_at !== owner.process_started_at) return true;
    if (owner.boot_id !== undefined && current.boot_id !== undefined && current.boot_id !== owner.boot_id) return true;
    return false;
  }
  const lockTime = fallbackLockTime ?? (await lstat(lockDirectory)).mtimeMs;
  return environment.now().getTime() - lockTime >= environment.staleAfterMs;
}

async function readProcessIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  let processStartedAt: string;
  try { processStartedAt = (await execute("ps", ["-p", String(pid), "-o", "lstart="])).trim(); } catch { return undefined; }
  if (processStartedAt.length === 0) return undefined;
  let bootId: string | undefined;
  try { bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(); } catch {
    try { bootId = (await execute("sysctl", ["-n", "kern.boottime"])).trim(); } catch { /* Process start still identifies PID reuse. */ }
  }
  return { process_started_at: processStartedAt, ...(bootId === undefined || bootId.length === 0 ? {} : { boot_id: bootId }) };
}

function execute(command: string, arguments_: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(command, arguments_, (error, stdout, stderr) => error === null ? resolveOutput(stdout) : reject(new Error(stderr.trim() || error.message)));
  });
}

async function writeOwner(path: string, value: ProcessLockOwner): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(`${JSON.stringify(value)}\n`); await file.sync(); } finally { await file.close(); }
}

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: unknown) { return !isErrorCode(error, "ESRCH"); }
}

function isErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
