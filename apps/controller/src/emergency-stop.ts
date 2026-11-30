import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Controller, RunRecord } from "@aidd-autopilot/core";

// The stop marker lives in the controller data directory, next to the tick lock. It is the only
// gate that blocks new dispatch during an emergency stop; reconcile and cleanup keep running.
const MARKER_FILE = "emergency-stop.json";

export interface EmergencyStopMarker {
  /** Unique per stop. Resume compares it to the marker it validated, so a newer stop is never deleted by mistake. */
  id?: string;
  reason: string;
  stopped_at: string;
}

/** A stable id for one stop: the marker's id, or a digest of the marker when it has none. Notifications use it. */
export function emergencyStopId(marker: Pick<EmergencyStopMarker, "id" | "reason" | "stopped_at">): string {
  return marker.id ?? createHash("sha256").update(JSON.stringify([marker.reason, marker.stopped_at])).digest("hex").slice(0, 32);
}

/** The block message every run stopped by this marker carries. */
export function emergencyStopMessage(marker: Pick<EmergencyStopMarker, "reason">): string {
  return `Emergency stop: ${marker.reason}`;
}

/**
 * The message a run is blocked with while a stop is in force, or undefined when none is. An unreadable
 * marker also counts as a stop, so runs fail closed.
 */
export async function activeEmergencyStopMessage(dataDirectory: string): Promise<string | undefined> {
  try {
    const marker = await readEmergencyStop(dataDirectory);
    return marker === undefined ? undefined : emergencyStopMessage(marker);
  } catch {
    return "Emergency stop: the marker is unreadable; run resumes only after controller resume removes it";
  }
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
      const { id } = parsed as EmergencyStopMarker;
      return {
        ...(typeof id === "string" ? { id } : {}),
        reason: (parsed as EmergencyStopMarker).reason,
        stopped_at: (parsed as EmergencyStopMarker).stopped_at,
      };
    }
  } catch {
    // Handled below: an unparsable marker still means the stop is in force.
  }
  throw new Error("Emergency stop marker is unreadable; dispatch stays refused until it is removed by controller resume");
}

/**
 * Writes the marker atomically (temp file, fsync, rename) with owner-only mode. A marker that
 * already exists is returned unchanged, so a repeated stop keeps the first reason and time.
 * The id is the caller's: a stop passes its own id on every write, so re-writing its marker is idempotent.
 */
export async function writeEmergencyStop(
  dataDirectory: string,
  reason: string,
  now: Date,
  id: string = randomUUID(),
): Promise<EmergencyStopMarker> {
  const existing = await readEmergencyStop(dataDirectory).catch(() => undefined);
  if (existing !== undefined) return existing;
  const marker: EmergencyStopMarker = { id, reason, stopped_at: now.toISOString() };
  const target = emergencyStopPath(dataDirectory);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(`${JSON.stringify(marker)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temporary, target);
  } catch (error: unknown) {
    await rm(temporary, { force: true });
    throw error;
  }
  return marker;
}

export async function clearEmergencyStop(dataDirectory: string): Promise<void> {
  await rm(emergencyStopPath(dataDirectory), { force: true });
}

/** The marker file's exact bytes, or undefined when there is no marker. Resume compares these, never a parsed view. */
async function readEmergencyStopText(dataDirectory: string): Promise<string | undefined> {
  try {
    return await readFile(emergencyStopPath(dataDirectory), "utf8");
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** A run still needs work when it is not terminal, its runner is not cleaned, or its block notice is pending. */
export function isUnfinished(record: Pick<RunRecord, "state" | "runner_cleanup_completed" | "pending_notice">): boolean {
  return record.state === "queued"
    || record.state === "starting"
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

const RESUME_CHANGED = "Resume refused: the emergency stop changed during resume; re-run resume";

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

/**
 * Removes the marker only when nothing is left to undo: no unfinished run and no labeled Docker
 * resource. Returns the id of the stop it removed (see emergencyStopId), or undefined when there was
 * no marker and so nothing to resume.
 */
export async function resumeController(input: {
  dataDirectory: string;
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state" | "runner_cleanup_completed" | "pending_notice">>;
  /** Automation fires that are not terminal yet. They count like unfinished runs. */
  unfinishedFires?: readonly string[];
  countLabeledResources: () => Promise<number>;
  /** Test seam: runs after the last check, right before the marker is removed. */
  hooks?: { beforeRemoval?: () => Promise<void> };
}): Promise<string | undefined> {
  const validated = await readEmergencyStopText(input.dataDirectory);
  if (validated === undefined) return undefined;
  const unfinished = [...input.records.filter(isUnfinished).map((record) => record.run_id), ...(input.unfinishedFires ?? [])];
  if (unfinished.length > 0) throw new Error(`Resume refused: runs not finished: ${unfinished.join(", ")}`);
  const labeled = await input.countLabeledResources();
  if (labeled > 0) throw new Error(`Resume refused: ${labeled} labeled run resource(s) still exist`);
  await input.hooks?.beforeRemoval?.();
  await removeValidatedMarker(input.dataDirectory, validated);
  return validatedStopId(validated);
}

/** The id of the marker resume removed. An unparsable marker is identified by a digest of its bytes. */
function validatedStopId(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const { id, reason, stopped_at: stoppedAt } = parsed as Record<string, unknown>;
      if (typeof id === "string") return id;
      if (typeof reason === "string" && typeof stoppedAt === "string") return emergencyStopId({ reason, stopped_at: stoppedAt });
    }
  } catch {
    // Handled below: an unparsable marker still has bytes to identify it by.
  }
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/**
 * Removes the marker only if it still holds the bytes resume validated. The marker is first renamed to a
 * unique name, so the bytes compared are the bytes removed. A marker that a stop wrote after the check
 * is linked back (link never replaces a marker a newer stop wrote since), and resume refuses.
 */
async function removeValidatedMarker(dataDirectory: string, validated: string): Promise<void> {
  const target = emergencyStopPath(dataDirectory);
  const parked = `${target}.resume.${randomUUID()}`;
  try {
    await rename(target, parked);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") throw new Error(RESUME_CHANGED);
    throw error;
  }
  if (await readFile(parked, "utf8") === validated) {
    await rm(parked, { force: true });
    return;
  }
  try {
    await link(parked, target);
  } catch (error: unknown) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  await rm(parked, { force: true });
  throw new Error(RESUME_CHANGED);
}

