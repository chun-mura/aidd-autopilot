import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUN_STAGES, type RunStage } from "./run-resources.js";

// The stage a run is in, for `controller status`. Only the runner parent on the host writes it, right before it
// starts a stage container, in the run's workspace directory. No container mounts that directory itself (only its
// input, quarantine, and publish subdirectories), so nothing a container wrote is read through this file. The
// workspace goes with the run when prune removes it.

export const RUN_PROGRESS_FILE = "progress.json";
const MAX_PROGRESS_BYTES = 512;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface RunProgress {
  stage: RunStage;
  /** When the runner parent started that stage's container. */
  started_at: string;
}

/** Replaces the progress file atomically (a new owner-only file renamed over the old one). */
export async function writeRunProgress(directory: string, progress: RunProgress): Promise<void> {
  const temporary = join(directory, `.${RUN_PROGRESS_FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ schema_version: 1, stage: progress.stage, started_at: progress.started_at })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, join(directory, RUN_PROGRESS_FILE));
  } catch (error: unknown) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Reads the progress file without following a link and within a size bound. Anything absent, unreadable, or not
 * exactly the shape writeRunProgress writes is undefined, which status shows as unknown.
 */
export async function readRunProgress(directory: string): Promise<RunProgress | undefined> {
  try {
    const file = await open(join(directory, RUN_PROGRESS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > MAX_PROGRESS_BYTES) return undefined;
      const buffer = Buffer.alloc(MAX_PROGRESS_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_PROGRESS_BYTES) return undefined;
      return parseRunProgress(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as unknown);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

function parseRunProgress(value: unknown): RunProgress | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "schema_version,stage,started_at" || record.schema_version !== 1) return undefined;
  const { stage, started_at: startedAt } = record;
  if (typeof stage !== "string" || !(RUN_STAGES as readonly string[]).includes(stage)) return undefined;
  if (typeof startedAt !== "string" || !ISO_INSTANT.test(startedAt) || Number.isNaN(Date.parse(startedAt))) return undefined;
  return { stage: stage as RunStage, started_at: startedAt };
}
