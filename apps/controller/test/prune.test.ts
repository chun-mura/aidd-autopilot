import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ControllerConfig } from "../src/config.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { writeEmergencyStop } from "../src/emergency-stop.js";
import { runCli } from "../src/main.js";
import { pruneTerminalRuns } from "../src/prune.js";
import { workspacePathFor } from "../src/run-paths.js";

const temporaryDirectories: string[] = [];
const NOW = new Date("2026-11-28T00:00:00.000Z");
const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-11-20T00:00:00.000Z";

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function dataDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-prune-")));
  temporaryDirectories.push(directory);
  return directory;
}

interface Fixture {
  run_id: string;
  state: string;
  state_changed_at: string;
  started_at?: string;
  runner_cleanup_completed?: boolean;
  pending_notice?: { kind: "blocked"; message: string };
  mode?: "production" | "shadow";
  withDirectories?: boolean;
  /** Overrides the recorded artifact directory, to test the path check. */
  artifactDirectory?: string;
}

/** Writes a RunRecord with its request, artifact directory, and workspace directory the way the controller does. */
async function writeRun(root: string, run: Fixture): Promise<{ artifacts: string; workspace: string }> {
  const mode = run.mode ?? "production";
  const artifacts = join(root, mode, "artifacts", run.run_id);
  const workspace = join(root, mode, "workspaces", `${run.run_id}-workspace`);
  await mkdir(join(root, mode, "runs"), { recursive: true });
  if (run.withDirectories !== false) {
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, "request.json"), "{}");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "limits.json"), "{}");
    // The runner parent's stage record for status lives in the workspace too.
    await writeFile(join(workspace, "progress.json"), "{}");
  }
  await writeFile(join(root, mode, "runs", `${run.run_id}.json`), JSON.stringify({
    run_id: run.run_id,
    state: run.state,
    state_changed_at: run.state_changed_at,
    ...(run.started_at === undefined ? {} : { started_at: run.started_at }),
    attempt: 1,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:runner",
    adapter_versions: {},
    runner_cleanup_completed: run.runner_cleanup_completed,
    pending_notice: run.pending_notice,
    request: { workspace: { working_dir: workspace, artifact_dir: run.artifactDirectory ?? artifacts } },
  }));
  return { artifacts, workspace };
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

describe("pruneTerminalRuns follow-up ledgers", () => {
  async function writeLedger(root: string, number: number, closedAt?: string): Promise<string> {
    const directory = join(root, "production", "pull-requests");
    await mkdir(directory, { recursive: true });
    const path = join(directory, `owner__repo__${number}.json`);
    await writeFile(path, JSON.stringify({
      schema_version: 1, repository: "owner/repo", number, branch: "aidd/x", runs: [], notified: [], consecutive_failures: { run: 0 },
      ...(closedAt === undefined ? {} : { closed: { at: closedAt } }),
    }));
    return path;
  }

  it("deletes only ledgers whose pull request closed before the cutoff, and keeps open ones however old", async () => {
    const root = await dataDirectory();
    const closedOld = await writeLedger(root, 1, OLD);
    const closedRecent = await writeLedger(root, 2, RECENT);
    const open = await writeLedger(root, 3);

    const dry = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: true });
    expect(dry.deleted.ledgers).toBe(1);
    expect(await exists(closedOld)).toBe(true);

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.deleted.ledgers).toBe(1);
    expect(await exists(closedOld)).toBe(false);
    expect(await exists(closedRecent)).toBe(true);
    expect(await exists(open)).toBe(true);
  });
});

describe("pruneTerminalRuns", () => {
  it("keeps runs dispatched in the current UTC month, which the period caps still count", async () => {
    const root = await dataDirectory();
    await writeRun(root, { run_id: "this-month", state: "succeeded", started_at: "2026-11-01T00:00:00.000Z", state_changed_at: "2026-11-02T00:00:00.000Z", runner_cleanup_completed: true });
    await writeRun(root, { run_id: "last-month", state: "succeeded", started_at: "2026-10-31T23:59:59.000Z", state_changed_at: "2026-11-01T01:00:00.000Z", runner_cleanup_completed: true });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 1, now: NOW, dryRun: false });

    expect(result.kept_budget_period).toBe(1);
    expect(result.candidates.map((candidate) => candidate.run_id)).toEqual(["last-month"]);
    expect(await exists(join(root, "production", "runs", "this-month.json"))).toBe(true);
  });

  it("deletes only terminal runs older than the cutoff, with their artifacts and workspace", async () => {
    const root = await dataDirectory();
    const old = await writeRun(root, { run_id: "old-blocked", state: "blocked", state_changed_at: OLD, runner_cleanup_completed: true });
    await writeRun(root, { run_id: "old-succeeded", state: "succeeded", state_changed_at: OLD, runner_cleanup_completed: true });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.deleted).toEqual({ runs: 2, artifacts: 2, workspaces: 2, ledgers: 0 });
    expect(await exists(join(root, "production", "runs", "old-blocked.json"))).toBe(false);
    expect(await exists(old.artifacts)).toBe(false);
    expect(await exists(old.workspace)).toBe(false);
    expect(await exists(join(old.workspace, "progress.json"))).toBe(false);
  });

  it("deletes the run lock file and worker log of a pruned run, and keeps those of a run it keeps", async () => {
    const root = await dataDirectory();
    await writeRun(root, { run_id: "old-blocked", state: "blocked", state_changed_at: OLD, runner_cleanup_completed: true });
    await writeRun(root, { run_id: "running", state: "running", state_changed_at: OLD, runner_cleanup_completed: false });
    await mkdir(join(root, "production", "locks"), { recursive: true });
    await mkdir(join(root, "production", "logs"), { recursive: true });
    for (const runId of ["old-blocked", "running"]) {
      await writeFile(join(root, "production", "locks", `${runId}.lock`), "");
      await writeFile(join(root, "production", "logs", `${runId}.log`), "worker output\n");
    }

    await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(await exists(join(root, "production", "locks", "old-blocked.lock"))).toBe(false);
    expect(await exists(join(root, "production", "logs", "old-blocked.log"))).toBe(false);
    expect(await exists(join(root, "production", "locks", "running.lock"))).toBe(true);
    expect(await exists(join(root, "production", "logs", "running.log"))).toBe(true);
  });

  it("never touches unfinished runs, runs with a pending notice, or runs still cleaning up", async () => {
    const root = await dataDirectory();
    const running = await writeRun(root, { run_id: "running", state: "running", state_changed_at: OLD, runner_cleanup_completed: false });
    const noticePending = await writeRun(root, {
      run_id: "notice",
      state: "blocked",
      state_changed_at: OLD,
      runner_cleanup_completed: true,
      pending_notice: { kind: "blocked", message: "x" },
    });
    const cleanupPending = await writeRun(root, { run_id: "cleanup", state: "blocked", state_changed_at: OLD, runner_cleanup_completed: false });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.deleted.runs).toBe(0);
    expect(result.kept_unfinished).toBe(3);
    for (const kept of [running, noticePending, cleanupPending]) expect(await exists(kept.artifacts)).toBe(true);
  });

  it("keeps terminal runs younger than the cutoff", async () => {
    const root = await dataDirectory();
    await writeRun(root, { run_id: "recent", state: "succeeded", state_changed_at: RECENT, runner_cleanup_completed: true });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.kept_recent).toBe(1);
    expect(result.deleted.runs).toBe(0);
  });

  it("leaves unreadable records in place and keeps the emergency-stop marker", async () => {
    const root = await dataDirectory();
    await mkdir(join(root, "production", "runs"), { recursive: true });
    await writeFile(join(root, "production", "runs", "torn.json"), "{\"run_id\":");
    await writeEmergencyStop(root, "token leak", new Date(OLD));

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 1, now: NOW, dryRun: false });

    expect(result.kept_unreadable).toBe(1);
    expect(await exists(join(root, "production", "runs", "torn.json"))).toBe(true);
    expect(await exists(join(root, "emergency-stop.json"))).toBe(true);
  });

  it("refuses to delete a recorded path that is outside the mode's own directories", async () => {
    const root = await dataDirectory();
    const outside = join(root, "outside-keep");
    await mkdir(outside, { recursive: true });
    await writeRun(root, {
      run_id: "escape",
      state: "failed",
      state_changed_at: OLD,
      runner_cleanup_completed: true,
      artifactDirectory: outside,
    });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.deleted.runs).toBe(1);
    expect(await exists(outside)).toBe(true);
  });

  it("deletes the artifact and workspace of every execution of a retried run, and the record last", async () => {
    const root = await dataDirectory();
    const first = "run-1";
    const retry = "run-1-retry";
    const firstArtifacts = join(root, "production", "artifacts", first);
    const retryArtifacts = join(root, "production", "artifacts", retry);
    const firstWorkspace = workspacePathFor(join(root, "production", "workspaces"), first);
    const retryWorkspace = workspacePathFor(join(root, "production", "workspaces"), retry);
    for (const directory of [firstArtifacts, retryArtifacts, firstWorkspace, retryWorkspace]) await mkdir(directory, { recursive: true });
    await mkdir(join(root, "production", "runs"), { recursive: true });
    await writeFile(join(root, "production", "runs", `${first}.json`), JSON.stringify({
      run_id: first,
      state: "blocked",
      state_changed_at: OLD,
      runner_cleanup_completed: true,
      execution_ids: [first, retry],
      request: { run_id: retry, workspace: { working_dir: retryWorkspace, artifact_dir: retryArtifacts } },
    }));

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.deleted).toEqual({ runs: 1, artifacts: 2, workspaces: 2, ledgers: 0 });
    for (const path of [firstArtifacts, retryArtifacts, firstWorkspace, retryWorkspace]) expect(await exists(path)).toBe(false);
    expect(await exists(join(root, "production", "runs", `${first}.json`))).toBe(false);
  });

  it("keeps the record when a directory removal fails, so the next prune finishes the job", async () => {
    const root = await dataDirectory();
    const retry = "run-2-retry";
    const retryArtifacts = join(root, "production", "artifacts", retry);
    const retryWorkspace = workspacePathFor(join(root, "production", "workspaces"), retry);
    const firstArtifacts = join(root, "production", "artifacts", "run-2");
    for (const directory of [retryArtifacts, retryWorkspace, firstArtifacts]) await mkdir(directory, { recursive: true });
    await mkdir(join(root, "production", "runs"), { recursive: true });
    await writeFile(join(root, "production", "runs", "run-2.json"), JSON.stringify({
      run_id: "run-2",
      state: "failed",
      state_changed_at: OLD,
      runner_cleanup_completed: true,
      execution_ids: ["run-2", retry],
      request: { run_id: retry, workspace: { working_dir: retryWorkspace, artifact_dir: retryArtifacts } },
    }));
    const failing = async (path: string) => {
      if (path === retryArtifacts) throw new Error("disk busy");
      await rm(path, { recursive: true, force: true });
    };

    await expect(pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false, removeTree: failing })).rejects.toThrow("disk busy");
    expect(await exists(join(root, "production", "runs", "run-2.json"))).toBe(true);

    const second = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(second.deleted.runs).toBe(1);
    expect(await exists(join(root, "production", "runs", "run-2.json"))).toBe(false);
    expect(await exists(retryArtifacts)).toBe(false);
    expect(await exists(retryWorkspace)).toBe(false);
  });

  it("dry-run lists the candidates and deletes nothing", async () => {
    const root = await dataDirectory();
    const old = await writeRun(root, { run_id: "old", state: "blocked", state_changed_at: OLD, runner_cleanup_completed: true });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: true });

    expect(result).toMatchObject({ dry_run: true, deleted: { runs: 1, artifacts: 1, workspaces: 1 } });
    expect(result.candidates).toEqual([{ mode: "production", run_id: "old", state_changed_at: OLD }]);
    expect(await exists(old.artifacts)).toBe(true);
    expect(await exists(join(root, "production", "runs", "old.json"))).toBe(true);
  });

  it("is idempotent: a second run finds nothing left to delete", async () => {
    const root = await dataDirectory();
    await writeRun(root, { run_id: "old", state: "blocked", state_changed_at: OLD, runner_cleanup_completed: true });
    await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    const second = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(second.deleted).toEqual({ runs: 0, artifacts: 0, workspaces: 0, ledgers: 0 });
    expect(second.candidates).toEqual([]);
  });

  it("applies the same rules to shadow runs", async () => {
    const root = await dataDirectory();
    const shadow = await writeRun(root, { run_id: "shadow-old", state: "succeeded", state_changed_at: OLD, runner_cleanup_completed: true, mode: "shadow" });

    const result = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 30, now: NOW, dryRun: false });

    expect(result.candidates).toEqual([{ mode: "shadow", run_id: "shadow-old", state_changed_at: OLD }]);
    expect(await exists(shadow.artifacts)).toBe(false);
  });
});

describe("controller prune command", () => {
  function captured(): { stream: Writable; text: () => string } {
    let contents = "";
    return { stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }), text: () => contents };
  }

  async function run(root: string, arguments_: string[]) {
    const stdout = captured();
    const stderr = captured();
    const config = { dataDirectory: root, containerRuntime: process.execPath } as unknown as ControllerConfig;
    const exitCode = await runCli(arguments_, {
      load: async () => config,
      compose: () => ({ controller: {} as never, repositoryConfigs: fixedRepositoryConfigs(["owner/repo"]), pullRequestPolicy: {} as never, stateDirectory: join(root, "production", "runs") }),
      stdout: stdout.stream,
      stderr: stderr.stream,
      now: () => NOW,
    });
    return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
  }

  it("prints counts as JSON and deletes when --dry-run is absent", async () => {
    const root = await dataDirectory();
    await writeRun(root, { run_id: "old", state: "blocked", state_changed_at: OLD, runner_cleanup_completed: true });

    const dry = await run(root, ["prune", "--older-than", "30", "--dry-run"]);
    expect(dry.exitCode).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ dry_run: true, deleted: { runs: 1, artifacts: 1, workspaces: 1 } });
    expect(await exists(join(root, "production", "runs", "old.json"))).toBe(true);

    const real = await run(root, ["prune", "--older-than", "30"]);
    expect(real.exitCode).toBe(0);
    expect(JSON.parse(real.stdout)).toMatchObject({ dry_run: false, deleted: { runs: 1 } });
    expect(await exists(join(root, "production", "runs", "old.json"))).toBe(false);
  });

  it("rejects a missing or malformed --older-than with usage", async () => {
    const root = await dataDirectory();
    expect((await run(root, ["prune"])).exitCode).toBe(2);
    expect((await run(root, ["prune", "--older-than", "thirty"])).exitCode).toBe(2);
    expect((await run(root, ["prune", "--older-than", "30", "--force"])).exitCode).toBe(2);
  });
});
