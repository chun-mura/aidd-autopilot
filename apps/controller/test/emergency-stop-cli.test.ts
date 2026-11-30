import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { NotificationEvent } from "@aidd-autopilot/core";
import type { ControllerConfig } from "../src/config.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { testGitHubApp } from "../../../fixtures/github-app.js";
import { clearEmergencyStop, readEmergencyStop, writeEmergencyStop } from "../src/emergency-stop.js";
import { HoldingNotifier } from "../src/holding-notifier.js";
import { runCli, withTickLock } from "../src/main.js";
import { runLockPath, withRunLock } from "../src/run-worker.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function captureStream(): { stream: Writable; text: () => string } {
  let contents = "";
  return {
    stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }),
    text: () => contents,
  };
}

async function fixture(runs: Array<{ run_id: string; state: string; runner_cleanup_completed: boolean }>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-emergency-stop-cli-")));
  temporaryDirectories.push(directory);
  const config: ControllerConfig = {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(directory, "source") },
    repositoryModelDataPolicies: {
      "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" },
    },
    dataDirectory: directory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: `proxy@sha256:${"b".repeat(64)}`,
    containerRuntime: process.execPath,
    containerRuntimeArgv0: "node",
    containerCpus: 2,
    containerMemory: "1g",
    containerPidsLimit: 64,
    workspaceSize: "2g",
    tmpSize: "512m",
    outputSize: "768m",
    maxArtifactBytes: 64 * 1024 * 1024,
    maxBundleBytes: 512 * 1024 * 1024,
    maxArtifactFiles: 2000,
    ingestTimeoutSeconds: 120,
    maxConcurrentRuns: 1,
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
  };
  const stateDirectory = join(directory, "production", "runs");
  await mkdir(stateDirectory, { recursive: true });
  for (const run of runs) {
    await writeFile(join(stateDirectory, `${run.run_id}.json`), JSON.stringify({
      ...run,
      attempt: 0,
      state_changed_at: "2026-11-28T00:00:00.000Z",
      workflow: { id: "aidd", version: "1" },
      runner_image_digest: "sha256:runner",
      adapter_versions: {},
    }));
  }
  const calls: string[] = [];
  // Like the real controller, stopping a run leaves it terminal and cleaned on disk.
  const finish = async (runId: string) => {
    const path = join(stateDirectory, `${runId}.json`);
    const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...record, state: "blocked", runner_cleanup_completed: true }));
  };
  const controller = {
    advance: async (runId: string) => { calls.push(`advance:${runId}`); },
    dispatch: async () => { calls.push("dispatch"); return []; },
    stopRun: async (runId: string, reason: string) => {
      calls.push(`stop:${runId}:${reason}`);
      await finish(runId);
    },
  };
  const compose = () => ({
    controller: controller as never,
    repositoryConfigs: fixedRepositoryConfigs(config.repositories),
    pullRequestPolicy: { assertPullRequestRequired: async () => { calls.push("protect"); } },
    stateDirectory,
  });
  return { directory, config, calls, compose, stateDirectory };
}

/** Holds a run's run lock until the returned release is called, as a live worker does. */
async function holdRunLock(f: Awaited<ReturnType<typeof fixture>>, runId: string): Promise<{ release: () => Promise<void> }> {
  let unblock: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  let locked: (() => void) | undefined;
  const acquired = new Promise<void>((resolve) => { locked = resolve; });
  const held = withRunLock(runLockPath(f.stateDirectory, runId), async () => { locked?.(); await blocked; });
  await acquired;
  return { release: async () => { unblock?.(); await held; } };
}

async function cli(
  arguments_: string[],
  f: Awaited<ReturnType<typeof fixture>>,
  extra: {
    countLabeledResources?: () => Promise<number>;
    lockWaitMs?: number;
    lockPollMs?: number;
    stopHooks?: { onWaitIteration?: () => Promise<void>; afterPass?: () => Promise<void> };
  } = {},
) {
  const stdout = captureStream();
  const stderr = captureStream();
  const exitCode = await runCli(arguments_, {
    load: async () => f.config,
    compose: f.compose,
    stdout: stdout.stream,
    stderr: stderr.stream,
    now: () => new Date("2026-11-28T10:00:00Z"),
    workers: "inline",
    ...extra,
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

describe("controller stop", () => {
  it("writes the marker first, then stops every unfinished run with the reason, and never ticks", async () => {
    const f = await fixture([
      { run_id: "live", state: "running", runner_cleanup_completed: false },
      { run_id: "done", state: "succeeded", runner_cleanup_completed: true },
    ]);

    const result = await cli(["stop", "--reason", "token leak"], f);

    expect(result.exitCode).toBe(0);
    expect(await readEmergencyStop(f.directory)).toMatchObject({ reason: "token leak", stopped_at: "2026-11-28T10:00:00.000Z" });
    expect(f.calls).toEqual(["stop:live:Emergency stop: token leak"]);
    // The marker printed is the one read under the tick lock, the same one the file holds.
    expect(JSON.parse(result.stdout)).toMatchObject({
      marker_read_under_lock: true,
      emergency_stop: await readEmergencyStop(f.directory),
      pending_runs: [],
    });
  });

  it("requires a non-empty reason", async () => {
    const f = await fixture([]);
    expect((await cli(["stop"], f)).exitCode).toBe(2);
    expect((await cli(["stop", "--reason", "  "], f)).exitCode).toBe(2);
    expect(await readEmergencyStop(f.directory)).toBeUndefined();
  });

  it("does not wait for a tick that holds the tick lock: it stops a run no worker owns at once", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const held = withTickLock(f.directory, async () => { await blocked; });
    await new Promise((resolve) => setTimeout(resolve, 20));

    try {
      const startedAt = Date.now();
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 5_000, lockPollMs: 10 });

      expect(result.exitCode).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(f.calls).toEqual(["stop:live:Emergency stop: token leak"]);
      expect(JSON.parse(result.stdout)).toMatchObject({ marker_read_under_lock: false, pending_runs: [] });
    } finally {
      unblock?.();
      await held;
    }
  });

  it("removes the containers of a run a live worker owns, leaves it to the worker, and lists it as pending after the wait", async () => {
    const f = await fixture([
      { run_id: "owned", state: "running", runner_cleanup_completed: false },
      { run_id: "orphan", state: "running", runner_cleanup_completed: false },
    ]);
    const worker = await holdRunLock(f, "owned");

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 60, lockPollMs: 10 });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("runs are still pending: owned");
      expect(result.stderr).toContain("worker");
      expect(JSON.parse(result.stdout)).toMatchObject({ marker_read_under_lock: true, pending_runs: ["owned"] });
      // The run no worker owns is stopped by stop; the owned one is never finalized behind its worker's back.
      expect(f.calls).toEqual(["stop:orphan:Emergency stop: token leak"]);
      expect(await readEmergencyStop(f.directory)).toMatchObject({ reason: "token leak", stopped_at: "2026-11-28T10:00:00.000Z" });
    } finally {
      await worker.release();
    }
  });

  it("returns as soon as the worker that owned a run has finished it", async () => {
    const f = await fixture([{ run_id: "owned", state: "running", runner_cleanup_completed: false }]);
    const worker = await holdRunLock(f, "owned");
    // A held tick lock makes stop call onWaitIteration before each pass, so the worker finishes at a fixed point:
    // after the first pass found the run owned, before the second. A timer cannot fix that point: under load it
    // fired between a pass's scan and its run-lock attempt, and stop then finalized the run itself.
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let locked: (() => void) | undefined;
    const tickLocked = new Promise<void>((resolve) => { locked = resolve; });
    const held = withTickLock(f.directory, async () => { locked?.(); await blocked; });
    await tickLocked;
    let iterations = 0;
    const onWaitIteration = async () => {
      iterations += 1;
      if (iterations !== 2) return;
      // The worker sees its containers removed, blocks its run, and exits.
      const path = join(f.stateDirectory, "owned.json");
      const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      await writeFile(path, JSON.stringify({ ...record, state: "blocked", runner_cleanup_completed: true }));
      await worker.release();
    };

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 5_000, lockPollMs: 10, stopHooks: { onWaitIteration } });

      expect(result.exitCode).toBe(0);
      expect(iterations).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ pending_runs: [], runs: [{ run_id: "owned", state: "blocked" }] });
      expect(f.calls).toEqual([]);
    } finally {
      await worker.release();
      unblock?.();
      await held;
    }
  });

  it("with the tick lock free, passes under it until the worker that owned a run has finished it", async () => {
    const f = await fixture([{ run_id: "owned", state: "running", runner_cleanup_completed: false }]);
    const worker = await holdRunLock(f, "owned");
    // afterPass runs between passes, so the worker finishes at a fixed point: after the first pass (under the
    // tick lock) found the run owned, before the second. No timer decides the order.
    let passes = 0;
    const afterPass = async () => {
      passes += 1;
      if (passes !== 1) return;
      const path = join(f.stateDirectory, "owned.json");
      const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      await writeFile(path, JSON.stringify({ ...record, state: "blocked", runner_cleanup_completed: true }));
      await worker.release();
    };
    let waitedWithoutLock = false;
    const onWaitIteration = async () => { waitedWithoutLock = true; };

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 5_000, lockPollMs: 10, stopHooks: { afterPass, onWaitIteration } });

      expect(result.exitCode).toBe(0);
      expect(passes).toBe(2);
      expect(waitedWithoutLock).toBe(false);
      expect(JSON.parse(result.stdout)).toMatchObject({ marker_read_under_lock: true, pending_runs: [], runs: [{ run_id: "owned", state: "blocked" }] });
      expect(f.calls).toEqual([]);
    } finally {
      await worker.release();
    }
  });

  it("a tick started after the stop marker dispatches nothing", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    expect((await cli(["stop", "--reason", "token leak"], f)).exitCode).toBe(0);

    const result = await cli(["tick"], f);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("emergency stop is active");
    expect(f.calls).not.toContain("dispatch");
  });

  it("is safe to re-run after a crash midway: the marker is kept and the unfinished run is stopped", async () => {
    const f = await fixture([{ run_id: "live", state: "collecting", runner_cleanup_completed: false }]);
    await writeEmergencyStop(f.directory, "first attempt", new Date("2026-11-28T09:00:00Z"));

    const result = await cli(["stop", "--reason", "second attempt"], f);

    expect(result.exitCode).toBe(0);
    expect(await readEmergencyStop(f.directory)).toMatchObject({ reason: "first attempt", stopped_at: "2026-11-28T09:00:00.000Z" });
    expect(f.calls).toEqual(["stop:live:Emergency stop: first attempt"]);
  });
});

describe("controller stop under races and faults", () => {
  it("keeps the stop marker in force when a resume removes it during the wait, and returns the same marker", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const held = withTickLock(f.directory, async () => { await blocked; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const worker = await holdRunLock(f, "live");
    // A resume removes the marker between passes. Stop must write its own marker back.
    let removed = false;
    const onWaitIteration = async () => {
      if (removed) return;
      removed = true;
      await clearEmergencyStop(f.directory);
    };

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 60, lockPollMs: 10, stopHooks: { onWaitIteration } });

      expect(removed).toBe(true);
      expect(result.exitCode).toBe(1);
      const printed = JSON.parse(result.stdout).emergency_stop;
      expect(printed).toMatchObject({ reason: "token leak", stopped_at: "2026-11-28T10:00:00.000Z" });
      expect(await readEmergencyStop(f.directory)).toEqual(printed);
    } finally {
      await worker.release();
      unblock?.();
      await held;
    }
  });

  it("still stops the runs and reports the write failure when the marker cannot be written", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    // A directory at the marker path makes the marker unreadable and unwritable.
    await mkdir(join(f.directory, "emergency-stop.json"));

    const result = await cli(["stop", "--reason", "token leak"], f);

    expect(result.exitCode).toBe(1);
    expect(f.calls).toEqual(["stop:live:Emergency stop: token leak"]);
    expect(result.stderr).toContain("emergency stop marker could not be written");
    expect(JSON.parse(result.stdout)).toMatchObject({ marker_write_error: expect.any(String), pending_runs: [] });
  });

  it("does not quarantine a corrupt run record in the scan outside the tick lock", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    const runs = join(f.directory, "production", "runs");
    await writeFile(join(runs, "broken.json"), "{not json");
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const held = withTickLock(f.directory, async () => { await blocked; });
    await new Promise((resolve) => setTimeout(resolve, 20));

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 60, lockPollMs: 10 });

      expect(result.exitCode).toBe(0);
      expect(await readdir(runs)).toContain("broken.json");
      expect(f.calls).toEqual(["stop:live:Emergency stop: token leak"]);
    } finally {
      unblock?.();
      await held;
    }
  });

  it("quarantines a corrupt run record under the tick lock", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    const runs = join(f.directory, "production", "runs");
    await writeFile(join(runs, "broken.json"), "{not json");

    const result = await cli(["stop", "--reason", "token leak"], f);

    expect(result.exitCode).toBe(0);
    expect(await readdir(runs)).not.toContain("broken.json");
    expect(result.stderr).toContain("broken.json");
  });
});

describe("dispatch gate while stopped", () => {
  for (const command of ["tick", "dry-run"]) {
    it(`${command} reconciles but refuses dispatch with the reason`, async () => {
      const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
      await writeEmergencyStop(f.directory, "token leak", new Date("2026-11-28T09:00:00Z"));

      const result = await cli([command], f);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("emergency stop is active");
      expect(result.stderr).toContain("token leak");
      expect(f.calls).toEqual(["advance:live"]);
    });
  }

  it("status shows the marker on stderr and keeps the JSON run list on stdout", async () => {
    const f = await fixture([]);
    await writeEmergencyStop(f.directory, "token leak", new Date("2026-11-28T09:00:00Z"));

    const result = await cli(["status", "--json"], f);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toContain("Emergency stop active");
  });

  it("status prints the human summary by default, with the stop and the refusing gate in the header", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    await writeEmergencyStop(f.directory, "token leak", new Date("2026-11-28T09:00:00Z"));

    const result = await cli(["status"], f);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("緊急停止: 有効");
    expect(result.stdout).toContain("token leak");
    expect(result.stdout).toContain("dispatch: 停止 (emergency_stop)");
    expect(result.stdout).toContain("live");
    expect(() => JSON.parse(result.stdout)).toThrow();
  });

  it("refuses unknown status arguments with the usage line", async () => {
    const f = await fixture([]);

    const result = await cli(["status", "--table"], f);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("status [--json]");
    expect(result.stdout).toBe("");
  });
});

describe("controller resume", () => {
  it("refuses while a labeled Docker resource exists, and keeps the marker", async () => {
    const f = await fixture([{ run_id: "done", state: "succeeded", runner_cleanup_completed: true }]);
    await writeEmergencyStop(f.directory, "x", new Date());

    const result = await cli(["resume"], f, { countLabeledResources: async () => 3 });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("3 labeled run resource");
    expect(await readEmergencyStop(f.directory)).toBeDefined();
  });

  it("refuses while a run is unfinished", async () => {
    const f = await fixture([{ run_id: "live", state: "retry_wait", runner_cleanup_completed: true }]);
    await writeEmergencyStop(f.directory, "x", new Date());

    const result = await cli(["resume"], f, { countLabeledResources: async () => 0 });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("live");
    expect(await readEmergencyStop(f.directory)).toBeDefined();
  });

  it("removes the marker once cleanup is complete", async () => {
    const f = await fixture([{ run_id: "done", state: "blocked", runner_cleanup_completed: true }]);
    await writeEmergencyStop(f.directory, "x", new Date());

    expect((await cli(["resume"], f, { countLabeledResources: async () => 0 })).exitCode).toBe(0);
    expect(await readEmergencyStop(f.directory)).toBeUndefined();
  });
});

describe("emergency stop notifications", () => {
  it("notifies the stop under the marker's id, without the operator's reason, and the resume of that stop", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    const events: NotificationEvent[] = [];
    const notifier = new HoldingNotifier({ notify: async (event: NotificationEvent) => { events.push(event); } });
    const withNotifier = { ...f, compose: () => ({ ...f.compose(), notifier }) };

    expect((await cli(["stop", "--reason", "token leak"], withNotifier)).exitCode).toBe(0);
    expect((await cli(["stop", "--reason", "again"], withNotifier)).exitCode).toBe(0);
    const marker = await readEmergencyStop(f.directory);
    expect((await cli(["resume"], withNotifier, { countLabeledResources: async () => 0 })).exitCode).toBe(0);

    // A repeated stop keeps the first marker, so its event repeats the same id and the notifier sends it once.
    expect(events).toEqual([
      { type: "emergency_stop", id: `emergency_stop:${marker!.id}`, occurred_at: "2026-11-28T10:00:00.000Z" },
      { type: "emergency_stop", id: `emergency_stop:${marker!.id}`, occurred_at: "2026-11-28T10:00:00.000Z" },
      { type: "emergency_resume", id: `emergency_resume:${marker!.id}`, occurred_at: "2026-11-28T10:00:00.000Z" },
    ]);
    expect(JSON.stringify(events)).not.toContain("token leak");
  });

  it("still sends the held notifications and the stop when a pass throws", async () => {
    const f = await fixture([
      { run_id: "owned", state: "running", runner_cleanup_completed: false },
      { run_id: "orphan", state: "running", runner_cleanup_completed: false },
    ]);
    const events: NotificationEvent[] = [];
    const notifier = new HoldingNotifier({ notify: async (event: NotificationEvent) => { events.push(event); } });
    const base = f.compose();
    const controller = {
      ...(base.controller as unknown as Record<string, unknown>),
      stopRun: async (runId: string, reason: string) => {
        await (base.controller as unknown as { stopRun: (id: string, why: string) => Promise<void> }).stopRun(runId, reason);
        await notifier.notify({ type: "blocked", id: `${runId}:blocked`, occurred_at: "2026-11-28T10:00:00.000Z", repository: "owner/repo", issue_number: 1, run_id: runId, reason_code: "emergency_stop", reason: "Emergency stop" });
      },
    };
    const worker = await holdRunLock(f, "owned");
    // A tick holds the tick lock, so every pass runs without it and calls the hook first; the second pass throws.
    let unblock: (() => void) | undefined;
    const tick = withTickLock(f.directory, async () => { await new Promise<void>((resolve) => { unblock = resolve; }); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    let passes = 0;

    try {
      const result = await cli(["stop", "--reason", "token leak"], { ...f, compose: () => ({ ...base, controller: controller as never, notifier }) }, {
        lockWaitMs: 5_000,
        lockPollMs: 10,
        stopHooks: { onWaitIteration: async () => { passes += 1; if (passes === 2) throw new Error("pass failed"); } },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("pass failed");
      expect(events.map((event) => event.type)).toEqual(["blocked", "emergency_stop"]);
      expect(events[0]).toMatchObject({ run_id: "orphan" });
    } finally {
      unblock?.();
      await tick;
      await worker.release();
    }
  });

  it("removes a worker-held run's containers and finalizes the others without waiting for a hanging webhook", async () => {
    const f = await fixture([
      { run_id: "owned", state: "running", runner_cleanup_completed: false },
      { run_id: "orphan-1", state: "running", runner_cleanup_completed: false },
      { run_id: "orphan-2", state: "retry_wait", runner_cleanup_completed: true },
    ]);
    // A container runtime that only logs its calls, so the test sees when stop reached the owned run's containers.
    const runtimeLog = join(f.directory, "runtime.log");
    const runtime = join(f.directory, "fake-docker");
    await writeFile(runtime, `#!/bin/sh\necho "$@" >> '${runtimeLog}'\n`, { mode: 0o700 });
    const config = { ...f.config, containerRuntime: runtime, containerRuntimeArgv0: "docker" };
    const removalSeenAtNotify: boolean[] = [];
    const hanging = {
      notify: async () => {
        removalSeenAtNotify.push(await readFile(runtimeLog, "utf8").then((text) => text.includes("ps"), () => false));
        await new Promise(() => undefined);
      },
    };
    const notifier = new HoldingNotifier(hanging, 50);
    const base = f.compose();
    // Like the real controller, a claimable run's block is notified while stop finalizes it.
    const controller = {
      ...(base.controller as unknown as Record<string, unknown>),
      stopRun: async (runId: string, reason: string) => {
        await (base.controller as unknown as { stopRun: (id: string, why: string) => Promise<void> }).stopRun(runId, reason);
        await notifier.notify({ type: "blocked", id: `${runId}:blocked`, occurred_at: "2026-11-28T10:00:00.000Z", repository: "owner/repo", issue_number: 1, run_id: runId, reason_code: "emergency_stop", reason: "Emergency stop" });
      },
    };
    const worker = await holdRunLock(f, "owned");

    try {
      const startedAt = Date.now();
      const result = await cli(["stop", "--reason", "token leak"], { ...f, config, compose: () => ({ ...base, controller: controller as never, notifier }) }, { lockWaitMs: 60, lockPollMs: 10 });

      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(JSON.parse(result.stdout)).toMatchObject({ pending_runs: ["owned"] });
      expect(f.calls).toEqual(["stop:orphan-1:Emergency stop: token leak", "stop:orphan-2:Emergency stop: token leak"]);
      expect(await readFile(runtimeLog, "utf8")).toContain("ps");
      // Two blocks and the stop itself, all sent only after the owned run's containers were reached.
      expect(removalSeenAtNotify).toEqual([true, true, true]);
    } finally {
      await worker.release();
    }
  });
});
