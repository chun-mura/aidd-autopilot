import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Controller, RunRecord } from "@aidd-autopilot/core";

// The stop marker lives in the controller data directory, next to the tick lock. It is the only
// gate that blocks new dispatch during an emergency stop; reconcile and cleanup keep running.
const MARKER_FILE = "emergency-stop.json";

export interface EmergencyStopMarker {
  reason: string;
  stopped_at: string;
}

export interface RunFailure {
  run_id: string;
  error: unknown;
}

export function emergencyStopPath(dataDirectory: string): string {
  return join(dataDirectory, MARKER_FILE);
}

/** Returns the active marker, or undefined. An unreadable marker counts as active, so dispatch stays refused. */
export async function readEmergencyStop(dataDirectory: string): Promise<EmergencyStopMarker | undefined> {
  let text: string;
  try {
    text = await readFile(emergencyStopPath(dataDirectory), "utf8");
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" && parsed !== null
      && typeof (parsed as EmergencyStopMarker).reason === "string"
      && typeof (parsed as EmergencyStopMarker).stopped_at === "string"
    ) {
      return { reason: (parsed as EmergencyStopMarker).reason, stopped_at: (parsed as EmergencyStopMarker).stopped_at };
    }
  } catch {
    // Handled below: an unparsable marker still means the stop is in force.
  }
  throw new Error("Emergency stop marker is unreadable; dispatch stays refused until it is removed by controller resume");
}

/**
 * Writes the marker atomically (temp file, fsync, rename) with owner-only mode. A marker that
 * already exists is returned unchanged, so a repeated stop keeps the first reason and time.
 */
export async function writeEmergencyStop(dataDirectory: string, reason: string, now: Date): Promise<EmergencyStopMarker> {
  const existing = await readEmergencyStop(dataDirectory).catch(() => undefined);
  if (existing !== undefined) return existing;
  const marker: EmergencyStopMarker = { reason, stopped_at: now.toISOString() };
  const target = emergencyStopPath(dataDirectory);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(`${JSON.stringify(marker)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, target);
  return marker;
}

export async function clearEmergencyStop(dataDirectory: string): Promise<void> {
  await rm(emergencyStopPath(dataDirectory), { force: true });
}

/** A run still needs work when it is not terminal, its runner is not cleaned, or its block notice is pending. */
export function isUnfinished(record: Pick<RunRecord, "state" | "runner_cleanup_completed" | "pending_notice">): boolean {
  return record.state === "starting"
    || record.state === "running"
    || record.state === "retry_wait"
    || record.state === "collecting"
    || record.runner_cleanup_completed === false
    || record.pending_notice !== undefined;
}

/** Ends every unfinished run as blocked with the reason. One run's failure does not stop the others. */
export async function stopRuns(
  controller: Pick<Controller, "stopRun">,
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state" | "runner_cleanup_completed" | "pending_notice">>,
  reason: string,
): Promise<RunFailure[]> {
  const failures: RunFailure[] = [];
  for (const record of records) {
    if (!isUnfinished(record)) continue;
    try {
      await controller.stopRun(record.run_id, reason);
    } catch (error: unknown) {
      failures.push({ run_id: record.run_id, error });
    }
  }
  return failures;
}

/**
 * Removes the marker only when nothing is left to undo: no unfinished run and no labeled Docker
 * resource. Without a marker there is nothing to resume.
 */
export async function resumeController(input: {
  dataDirectory: string;
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state" | "runner_cleanup_completed" | "pending_notice">>;
  countLabeledResources: () => Promise<number>;
}): Promise<boolean> {
  if (!await markerExists(input.dataDirectory)) return false;
  const unfinished = input.records.filter(isUnfinished).map((record) => record.run_id);
  if (unfinished.length > 0) throw new Error(`Resume refused: runs not finished: ${unfinished.join(", ")}`);
  const labeled = await input.countLabeledResources();
  if (labeled > 0) throw new Error(`Resume refused: ${labeled} labeled run resource(s) still exist`);
  await clearEmergencyStop(input.dataDirectory);
  return true;
}

async function markerExists(dataDirectory: string): Promise<boolean> {
  try {
    await stat(emergencyStopPath(dataDirectory));
    return true;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
