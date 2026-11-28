import { readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { RunRecord } from "@aidd-autopilot/core";
import { isUnfinished } from "./emergency-stop.js";

// Retention for terminal runs. Deletes a run's RunRecord, request and artifact directory, and workspace
// directory once the record's last state change is older than the cutoff. Non-terminal runs, the
// emergency-stop marker, the tick lock, and unreadable records are never touched.

export const PRUNE_MODES = ["production", "shadow"] as const;

export interface PruneOptions {
  dataDirectory: string;
  olderThanDays: number;
  now: Date;
  dryRun: boolean;
}

export interface PruneCounts {
  runs: number;
  artifacts: number;
  workspaces: number;
}

export interface PruneResult {
  dry_run: boolean;
  older_than_days: number;
  cutoff: string;
  /** Counts of what was deleted, or of what would be deleted with --dry-run. */
  deleted: PruneCounts;
  /** Terminal runs younger than the cutoff. */
  kept_recent: number;
  /** Runs that are not finished yet. Never deleted. */
  kept_unfinished: number;
  /** Files that could not be read as RunRecords. Left in place for a human. */
  kept_unreadable: number;
  /** Run ids that would be (dry run) or were (real run) deleted, per mode. */
  candidates: Array<{ mode: string; run_id: string; state_changed_at: string }>;
}

type RecordView = Pick<RunRecord, "run_id" | "state" | "state_changed_at" | "runner_cleanup_completed" | "pending_notice"> & {
  request?: { workspace?: { working_dir?: unknown; artifact_dir?: unknown } };
};

const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Deletes terminal runs older than the cutoff. Idempotent: a second run finds nothing left to delete. */
export async function pruneTerminalRuns(options: PruneOptions): Promise<PruneResult> {
  const cutoffMs = options.now.getTime() - options.olderThanDays * 24 * 60 * 60 * 1000;
  const result: PruneResult = {
    dry_run: options.dryRun,
    older_than_days: options.olderThanDays,
    cutoff: new Date(cutoffMs).toISOString(),
    deleted: { runs: 0, artifacts: 0, workspaces: 0 },
    kept_recent: 0,
    kept_unfinished: 0,
    kept_unreadable: 0,
    candidates: [],
  };
  for (const mode of PRUNE_MODES) {
    const runsDirectory = join(options.dataDirectory, mode, "runs");
    const names = await listJsonFiles(runsDirectory);
    for (const name of names) {
      const record = await readRecordView(join(runsDirectory, name));
      if (record === undefined || record.run_id !== name.slice(0, -".json".length) || !SAFE_RUN_ID.test(record.run_id)) {
        result.kept_unreadable += 1;
        continue;
      }
      if (isUnfinished(record) || !isTerminalState(record.state)) {
        result.kept_unfinished += 1;
        continue;
      }
      const changedAt = Date.parse(record.state_changed_at);
      if (Number.isNaN(changedAt)) {
        result.kept_unreadable += 1;
        continue;
      }
      if (changedAt > cutoffMs) {
        result.kept_recent += 1;
        continue;
      }
      const artifactsRoot = join(options.dataDirectory, mode, "artifacts");
      const artifactDirectory = ownedPath(record.request?.workspace?.artifact_dir, artifactsRoot) ?? join(artifactsRoot, record.run_id);
      const workspaceDirectory = ownedPath(record.request?.workspace?.working_dir, join(options.dataDirectory, mode, "workspaces"));
      result.candidates.push({ mode, run_id: record.run_id, state_changed_at: record.state_changed_at });
      result.deleted.runs += 1;
      if (artifactDirectory !== undefined && await exists(artifactDirectory)) result.deleted.artifacts += 1;
      if (workspaceDirectory !== undefined && await exists(workspaceDirectory)) result.deleted.workspaces += 1;
      if (options.dryRun) continue;
      await rm(join(runsDirectory, name), { force: true });
      if (artifactDirectory !== undefined) await rm(artifactDirectory, { recursive: true, force: true });
      if (workspaceDirectory !== undefined) await rm(workspaceDirectory, { recursive: true, force: true });
    }
  }
  return result;
}

function isTerminalState(state: string): boolean {
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed";
}

/** A recorded path is deleted only when it is a direct child of the mode's own directory. */
function ownedPath(value: unknown, parent: string): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/")) return undefined;
  const path = resolve(value);
  return dirname(path) === resolve(parent) && path !== resolve(parent) ? path : undefined;
}

async function listJsonFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function readRecordView(path: string): Promise<RecordView | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Partial<RecordView>;
    if (typeof record.run_id !== "string" || typeof record.state !== "string" || typeof record.state_changed_at !== "string") return undefined;
    return record as RecordView;
  } catch {
    return undefined;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
