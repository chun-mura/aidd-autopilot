import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ControllerConfig } from "../src/config.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { clearEmergencyStop, readEmergencyStop, writeEmergencyStop } from "../src/emergency-stop.js";
import { runCli, withTickLock } from "../src/main.js";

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
    controllerGithubToken: "controller-token",
    runnerGithubToken: "runner-token",
    runnerGithubTokenExpiresAt: "2099-01-01T00:00:00Z",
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
    reconcile: async (runId: string) => { calls.push(`reconcile:${runId}`); },
    retry: async (runId: string) => { calls.push(`retry:${runId}`); },
    tick: async () => { calls.push("tick"); },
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
  return { directory, config, calls, compose };
}

async function cli(
  arguments_: string[],
  f: Awaited<ReturnType<typeof fixture>>,
  extra: { countLabeledResources?: () => Promise<number>; lockWaitMs?: number; lockPollMs?: number; stopHooks?: { onWaitIteration?: () => Promise<void> } } = {},
) {
  const stdout = captureStream();
  const stderr = captureStream();
  const exitCode = await runCli(arguments_, {
    load: async () => f.config,
    compose: f.compose,
    stdout: stdout.stream,
    stderr: stderr.stream,
    now: () => new Date("2026-11-28T10:00:00Z"),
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

  it("waits for a tick that holds the lock, then stops the runs", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const held = withTickLock(f.directory, async () => { await blocked; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    setTimeout(() => unblock?.(), 100);

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 5_000, lockPollMs: 10 });

      expect(result.exitCode).toBe(0);
      expect(f.calls).toEqual(["stop:live:Emergency stop: token leak"]);
    } finally {
      unblock?.();
      await held;
    }
  });

  it("returns after the wait with the run listed as pending when the tick lock stays held, and stops no run itself", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const held = withTickLock(f.directory, async () => { await blocked; });
    await new Promise((resolve) => setTimeout(resolve, 20));

    try {
      const result = await cli(["stop", "--reason", "token leak"], f, { lockWaitMs: 60, lockPollMs: 10 });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("runs are still pending: live");
      expect(result.stderr).toContain("tick lock");
      expect(JSON.parse(result.stdout)).toMatchObject({ marker_read_under_lock: false, pending_runs: ["live"] });
      expect(f.calls).toEqual([]);
      expect(await readEmergencyStop(f.directory)).toMatchObject({ reason: "token leak", stopped_at: "2026-11-28T10:00:00.000Z" });
    } finally {
      unblock?.();
      await held;
    }
  });

  it("a tick started after the stop marker dispatches nothing", async () => {
    const f = await fixture([{ run_id: "live", state: "running", runner_cleanup_completed: false }]);
    expect((await cli(["stop", "--reason", "token leak"], f)).exitCode).toBe(0);

    const result = await cli(["tick"], f);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("emergency stop is active");
    expect(f.calls).not.toContain("tick");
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
    // A resume removes the marker while stop waits for the lock. Stop must write its own marker back.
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

      expect(result.exitCode).toBe(1);
      expect(await readdir(runs)).toContain("broken.json");
      expect(f.calls).toEqual([]);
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
      expect(f.calls).toEqual(["reconcile:live"]);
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
