import { readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { chargedAt, isTerminalFire, periodKey, type FireState, type RunRecord } from "@aidd-autopilot/core";
import { isUnfinished } from "./emergency-stop.js";
import { workspacePathFor } from "./run-paths.js";
import { pruneNotifications } from "./webhook-notifier.js";

// Retention for terminal runs. Deletes every execution's artifact and workspace directory, then the run's
// RunRecord, once the record's last state change is older than the cutoff. The record goes last: if a
// removal fails, the record stays and the next prune finds and finishes the same run. The run's lock file
// and worker log are removed with it. Non-terminal runs,
// the emergency-stop marker, the tick lock, and unreadable records are never touched. A follow-up ledger is kept
// while its pull request is open (it holds the counts and processed events that outlive the RunRecords), and is
// deleted once the pull request closed before the cutoff.
//
// Runs dispatched in the current UTC month are kept whatever their age: the period caps count spend from the
// RunRecords on disk, so deleting one would silently give its spend back to the month (and the day). The month
// is kept even without host caps, because a repository may declare its own monthly cap in its config file,
// which prune cannot see.

export const PRUNE_MODES = ["production", "shadow"] as const;

export interface PruneOptions {
  dataDirectory: string;
  olderThanDays: number;
  now: Date;
  dryRun: boolean;
  /** Removes one directory tree. Injected by tests to fail a removal; defaults to recursive force removal. */
  removeTree?: (path: string) => Promise<void>;
}

export interface PruneCounts {
  runs: number;
  artifacts: number;
  workspaces: number;
  /** Follow-up ledgers of pull requests that closed before the cutoff. */
  ledgers: number;
}

export interface PruneResult {
  dry_run: boolean;
  older_than_days: number;
  cutoff: string;
  /** Counts of what was deleted, or of what would be deleted with --dry-run. */
  deleted: PruneCounts;
  /** Terminal runs younger than the cutoff. */
  kept_recent: number;
  /** Terminal runs older than the cutoff but dispatched in the current UTC month, which the period caps still count. */
  kept_budget_period: number;
  /** Runs that are not finished yet. Never deleted. */
  kept_unfinished: number;
  /** Files that could not be read as RunRecords. Left in place for a human. */
  kept_unreadable: number;
  /** Run ids that would be (dry run) or were (real run) deleted, per mode. */
  candidates: Array<{ mode: string; run_id: string; state_changed_at: string }>;
  /** Notification sent-id markers and failure-log lines older than the cutoff that were (or would be) removed. */
  notifications: { sent: number; failures: number };
  /**
   * Automation fire records: terminal ones older than the cutoff go with their artifact (limits.json) and fixed
   * copy. Unfinished fires are never touched. Fires spend nothing, so no budget period keeps them.
   */
  fires: { deleted: number; kept_unfinished: number; candidates: string[] };
}

type RecordView = Pick<RunRecord, "run_id" | "state" | "state_changed_at" | "started_at" | "runner_cleanup_completed" | "pending_notice"> & {
  execution_ids?: unknown;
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
    deleted: { runs: 0, artifacts: 0, workspaces: 0, ledgers: 0 },
    kept_recent: 0,
    kept_budget_period: 0,
    kept_unfinished: 0,
    kept_unreadable: 0,
    candidates: [],
    notifications: { sent: 0, failures: 0 },
    fires: { deleted: 0, kept_unfinished: 0, candidates: [] },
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
      if (chargedInCurrentMonth(record, options.now)) {
        result.kept_budget_period += 1;
        continue;
      }
      const artifactsRoot = join(options.dataDirectory, mode, "artifacts");
      const workspacesRoot = join(options.dataDirectory, mode, "workspaces");
      const executions = executionIds(record);
      const artifactDirectories = unique([
        ownedPath(record.request?.workspace?.artifact_dir, artifactsRoot) ?? join(artifactsRoot, record.run_id),
        ...executions.map((executionId) => join(artifactsRoot, executionId)),
      ]);
      const workspaceDirectories = unique([
        ownedPath(record.request?.workspace?.working_dir, workspacesRoot),
        ...executions.map((executionId) => workspacePathFor(workspacesRoot, executionId)),
      ].filter((path): path is string => path !== undefined));
      const existingArtifacts = await existingPaths(artifactDirectories);
      const existingWorkspaces = await existingPaths(workspaceDirectories);
      result.candidates.push({ mode, run_id: record.run_id, state_changed_at: record.state_changed_at });
      result.deleted.runs += 1;
      result.deleted.artifacts += existingArtifacts.length;
      result.deleted.workspaces += existingWorkspaces.length;
      if (options.dryRun) continue;
      const removeTree = options.removeTree ?? ((path: string) => rm(path, { recursive: true, force: true }));
      for (const path of [...existingArtifacts, ...existingWorkspaces]) await removeTree(path);
      // The run lock file and the worker log go with the run. No worker holds a terminal, cleaned run's lock.
      await rm(join(options.dataDirectory, mode, "locks", `${record.run_id}.lock`), { force: true });
      await rm(join(options.dataDirectory, mode, "logs", `${record.run_id}.log`), { force: true });
      await rm(join(runsDirectory, name), { force: true });
    }
    const ledgersDirectory = join(options.dataDirectory, mode, "pull-requests");
    for (const name of await listJsonFiles(ledgersDirectory)) {
      const closedAt = await ledgerClosedAt(join(ledgersDirectory, name));
      if (closedAt === undefined || closedAt > cutoffMs) continue;
      result.deleted.ledgers += 1;
      if (!options.dryRun) await rm(join(ledgersDirectory, name), { force: true });
    }
  }
  result.notifications = await pruneNotifications({ dataDirectory: options.dataDirectory, cutoffMs, dryRun: options.dryRun });
  await pruneFires(options, cutoffMs, result);
  return result;
}

/** When the ledger's pull request was seen closed, or undefined for an open, unreadable, or foreign file. */
async function ledgerClosedAt(path: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const closed = (parsed as { schema_version?: unknown; closed?: { at?: unknown } }).closed;
    if ((parsed as { schema_version?: unknown }).schema_version !== 1 || typeof closed?.at !== "string") return undefined;
    const at = Date.parse(closed.at);
    return Number.isNaN(at) ? undefined : at;
  } catch {
    return undefined;
  }
}

const FIRE_ID = /^fire-[A-Za-z0-9-]{1,64}$/;

async function pruneFires(options: PruneOptions, cutoffMs: number, result: PruneResult): Promise<void> {
  const mode = join(options.dataDirectory, "production");
  const firesDirectory = join(mode, "automation-fires");
  for (const name of await listJsonFiles(firesDirectory)) {
    const fireId = name.slice(0, -".json".length);
    if (!FIRE_ID.test(fireId)) continue;
    let record: { state?: unknown; state_changed_at?: unknown } | undefined;
    try {
      record = JSON.parse(await readFile(join(firesDirectory, name), "utf8")) as typeof record;
    } catch {
      continue;
    }
    if (typeof record?.state !== "string" || !isTerminalFire(record.state as FireState)) {
      result.fires.kept_unfinished += 1;
      continue;
    }
    const changedAt = typeof record?.state_changed_at === "string" ? Date.parse(record.state_changed_at) : Number.NaN;
    if (Number.isNaN(changedAt) || changedAt > cutoffMs) continue;
    result.fires.deleted += 1;
    result.fires.candidates.push(fireId);
    if (options.dryRun) continue;
    const removeTree = options.removeTree ?? ((path: string) => rm(path, { recursive: true, force: true }));
    await removeTree(join(mode, "artifacts", fireId));
    await removeTree(workspacePathFor(join(mode, "workspaces"), fireId));
    await rm(join(mode, "locks", `${fireId}.lock`), { force: true });
    await rm(join(mode, "logs", `${fireId}.log`), { force: true });
    await rm(join(firesDirectory, name), { force: true });
  }
}

/** Every execution of a run: the original run id, then each retry's execution id. Only safe ids are kept. */
function executionIds(record: RecordView): string[] {
  const recorded = Array.isArray(record.execution_ids) ? record.execution_ids : [];
  return unique([record.run_id, ...recorded.filter((id): id is string => typeof id === "string")])
    .filter((id) => SAFE_RUN_ID.test(id));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

async function existingPaths(paths: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) if (await exists(path)) found.push(path);
  return found;
}

/** The same attribution as the caps (chargedAt): the dispatch time, else the last state change. Unparseable counts as current. */
function chargedInCurrentMonth(record: RecordView, now: Date): boolean {
  const at = chargedAt(record);
  return at === undefined || periodKey("monthly", at) === periodKey("monthly", now);
}

function isTerminalState(state: string): boolean {
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed" || state === "split_proposed";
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
