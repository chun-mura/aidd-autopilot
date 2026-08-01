import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Controller, FileRunStore, type IssueContext, type IssueSource, type PullRequestInput, type RunArtifacts, type RunnerLauncher, type TaskRef } from "@aidd-autopilot/core";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { loadConfig, type ControllerConfig } from "../src/config.js";
import { compareArtifacts, controllerDefaultEgressDomains, ensureControllerDataDirectory, GitWorkspaceManager, reconcileExistingRuns, resumeRetryWaitRuns, runCli, ShadowIssueSource, verifyWorkspaceRepository, withTickLock } from "../src/main.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function configFile(overrides: Record<string, unknown> = {}): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-controller-config-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "config.json");
  await writeFile(path, `${JSON.stringify({
    repositories: ["owner/repo"],
    controller_github_token: "controller-token",
    runner_github_token: "runner-token",
    runner_model_token: "model-token",
    runner_model_auth_mode: "oauth",
    runner_image: "registry.example/aidd-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    repository_workspaces: { "owner/repo": "/work/repo" },
    data_directory: "/private/controller",
    egress: "allowlist",
    egress_allowlist: ["api.github.com"],
    ...overrides,
  })}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

describe("controller configuration", () => {
  it("shares the complete versioned default egress policy", () => {
    expect(controllerDefaultEgressDomains()).toEqual(expect.arrayContaining([
      "registry.npmjs.org",
      "pypi.org",
      "crates.io",
      "proxy.golang.org",
      "repo.maven.apache.org",
      "rubygems.org",
    ]));
  });
  it("loads a mode-0600 config with three separately named credentials", async () => {
    const config = await loadConfig(await configFile());

    expect(config.controllerGithubToken).toBe("controller-token");
    expect(config.runnerGithubToken).toBe("runner-token");
    expect(config.runnerModelToken).toBe("model-token");
    expect(config.limits.max_attempts).toBe(2);
  });

  it("rejects a config readable by group or other users", async () => {
    const path = await configFile();
    await chmod(path, 0o640);

    await expect(loadConfig(path)).rejects.toThrow("mode 0600");
  });

  it.each([
    ["controller_github_token", ""],
    ["runner_github_token", ""],
    ["runner_model_token", ""],
  ])("rejects a missing %s", async (field, value) => {
    await expect(loadConfig(await configFile({ [field]: value }))).rejects.toThrow("credential");
  });

  it("rejects reusing the controller credential as the runner credential", async () => {
    await expect(loadConfig(await configFile({ runner_github_token: "controller-token" }))).rejects.toThrow("separate");
  });

  it("requires an explicit workspace mapping for every configured repository", async () => {
    await expect(loadConfig(await configFile({ repositories: ["owner/repo", "other/repo"] }))).rejects.toThrow("workspace mapping");
    await expect(loadConfig(await configFile({
      repositories: ["owner/repo", "other/repo"],
      repository_workspaces: { "owner/repo": "/work/repo", "other/repo": "/work/other" },
    }))).resolves.toMatchObject({
      repositoryWorkspaces: { "owner/repo": "/work/repo", "other/repo": "/work/other" },
    });
  });

  it("requires an explicit runner model authentication mode", async () => {
    await expect(loadConfig(await configFile({ runner_model_auth_mode: "cookie" }))).rejects.toThrow("runner_model_auth_mode");
    await expect(loadConfig(await configFile({ runner_model_auth_mode: "api_key" }))).resolves.toMatchObject({ runnerModelAuthMode: "api_key" });
  });

  it("rejects an unpinned runner image", async () => {
    await expect(loadConfig(await configFile({ runner_image: "aidd-runner:latest" }))).rejects.toThrow("digest");
  });

  it("accepts the raw immutable Docker image ID emitted by the local build", async () => {
    const imageId = `sha256:${"a".repeat(64)}`;

    await expect(loadConfig(await configFile({ runner_image: imageId }))).resolves.toMatchObject({
      runnerImage: imageId,
    });
  });

  it("refuses open egress without an explicit acknowledgement", async () => {
    await expect(loadConfig(await configFile({ egress: "open" }))).rejects.toThrow("allow_open_egress");
    await expect(loadConfig(await configFile({ egress: "open", allow_open_egress: true }))).resolves.toMatchObject({ egress: "open" });
  });

  it("validates and exposes Docker resource limits", async () => {
    await expect(loadConfig(await configFile({ container_memory: "6g", container_pids_limit: 256 }))).resolves.toMatchObject({
      containerMemory: "6g",
      containerPidsLimit: 256,
    });
    await expect(loadConfig(await configFile({ container_memory: "", container_pids_limit: 0 }))).rejects.toThrow();
  });
});

describe("shadow and migration comparison", () => {
  it("records predicted mutations without changing the issue or creating a PR", async () => {
    const real = new RecordingIssueSource();
    const shadow = new ShadowIssueSource(real);
    const task = (await shadow.listQueued())[0]!;

    await shadow.markRunning(task);
    await shadow.publishPullRequest(task, { branch: "aidd/1", title: "T", body: "B", idempotency_key: "run-1" });
    await shadow.markDone(task, "shadow://pull-request/run-1", "run-1");

    expect(real.mutations).toEqual([]);
    expect(shadow.predictedTerminalResult()).toEqual({ state: "succeeded", pr_body: "B" });
  });

  it("reports terminal status, PR body, and total-cost mismatches", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-compare-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy.json");
    const controller = join(directory, "controller.json");
    await writeFile(legacy, JSON.stringify({ terminal_status: "done", pr_body: "old", total_cost: 1.2, validation_summary: "pass" }));
    await writeFile(controller, JSON.stringify({ terminal_status: "blocked", pr_body: "new", total_cost: 2.4, validation_summary: "pass" }));

    const comparison = await compareArtifacts(legacy, controller);

    expect(comparison.equal).toBe(false);
    expect(comparison.mismatches.map(({ field }) => field)).toEqual(["terminal_status", "pr_body", "total_cost"]);
    expect(JSON.parse(await readFile(controller, "utf8"))).toMatchObject({ terminal_status: "blocked" });
  });

  it("rejects cutover when validation summaries differ", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-validation-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy.json");
    const controller = join(directory, "controller.json");
    await writeFile(legacy, JSON.stringify({ terminal_status: "done", pr_body: "body", total_cost: 1, validation_summary: "12 checks passed" }));
    await writeFile(controller, JSON.stringify({ terminal_status: "done", pr_body: "body", total_cost: 1, validation_summary: "11 checks passed" }));

    const comparison = await compareArtifacts(legacy, controller);

    expect(comparison.equal).toBe(false);
    expect(comparison.mismatches.map(({ field }) => field)).toEqual(["validation_summary"]);
  });

  it("normalizes a native controller RunResult before comparison", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-native-result-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy.json");
    const controller = join(directory, "result.json");
    await writeFile(legacy, JSON.stringify({ terminal_status: "done", pr_body: "body", total_cost: 1.5, validation_summary: "pass" }));
    await writeFile(controller, JSON.stringify({
      schema_version: 1,
      run_id: "run-1",
      status: "succeeded",
      finished_at: "2026-08-01T00:00:00.000Z",
      artifacts: { pr_body: "body", total_cost: "1.5", validation_summary: "pass" },
    }));

    await expect(compareArtifacts(legacy, controller)).resolves.toEqual({ equal: true, mismatches: [] });
  });

  it.each(["needs_info", "blocked"])("normalizes a native pre-verification controller %s result", async (status) => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-native-terminal-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy.json");
    const controller = join(directory, "result.json");
    await writeFile(legacy, JSON.stringify({ terminal_status: status, pr_body: null, total_cost: 0, validation_summary: status }));
    await writeFile(controller, JSON.stringify({
      schema_version: 1,
      run_id: "run-1",
      status,
      finished_at: "2026-08-01T00:00:00.000Z",
      artifacts: {},
    }));

    await expect(compareArtifacts(legacy, controller)).resolves.toEqual({ equal: true, mismatches: [] });
  });

  it("projects a native legacy artifact directory before comparison", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-legacy-artifacts-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy");
    const controller = join(directory, "controller.json");
    await mkdir(legacy);
    await writeFile(join(legacy, "FINALIZED"), "aidd:done\n");
    await writeFile(join(legacy, "usage.json"), '{"total_usd":1.5}\n');
    await writeFile(join(legacy, "pr_body.md"), "body\n");
    await writeFile(join(legacy, "verify_result.json"), '{"status":"pass","details":"pass"}\n');
    await writeFile(controller, JSON.stringify({ terminal_status: "succeeded", pr_body: "body\n", total_cost: 1.5, validation_summary: "pass" }));

    await expect(compareArtifacts(legacy, controller)).resolves.toEqual({ equal: true, mismatches: [] });
  });

  it.each([
    ["dry-run", "succeeded"],
    ["aidd:needs-info", "needs_info"],
    ["aidd:blocked", "blocked"],
  ])("projects a pre-verification legacy %s result", async (legacyStatus, terminalStatus) => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-legacy-terminal-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy");
    const controller = join(directory, "controller.json");
    await mkdir(legacy);
    await writeFile(join(legacy, "FINALIZED"), `${legacyStatus}\n`);
    await writeFile(controller, JSON.stringify({
      terminal_status: terminalStatus,
      pr_body: null,
      total_cost: 0,
      validation_summary: terminalStatus,
    }));

    await expect(compareArtifacts(legacy, controller)).resolves.toEqual({ equal: true, mismatches: [] });
  });

  it("projects a legacy runner crash without requiring FINALIZED or verification output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-legacy-crash-"));
    temporaryDirectories.push(directory);
    const legacy = join(directory, "legacy");
    const controller = join(directory, "controller.json");
    await mkdir(legacy);
    await writeFile(join(legacy, "container.log"), "runner exited unexpectedly\n");
    await writeFile(controller, JSON.stringify({ terminal_status: "blocked", pr_body: null, total_cost: 0, validation_summary: "blocked" }));

    await expect(compareArtifacts(legacy, controller)).resolves.toEqual({ equal: true, mismatches: [] });
  });

  it.each([
    ["a blocked launch", "launch" as const, 0],
    ["a thrown collection failure", "collect" as const, 1],
  ])("persists a canonical prediction after %s without a RunResult", async (_description, failure, expectedExitCode) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-shadow-abnormal-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    const stateDirectory = join(directory, "shadow", "runs");
    const artifactDirectory = join(directory, "shadow", "artifacts", "run-shadow");
    const shadow = new ShadowIssueSource(new RecordingIssueSource());
    const runner: RunnerLauncher = {
      launch: async () => {
        if (failure === "launch") throw new Error("fixture launch failure");
        return { run_id: "run-shadow" };
      },
      collect: async () => { throw new Error("fixture collection failure"); },
      cleanup: async () => undefined,
    };
    const controller = new Controller({
      issue: shadow,
      runner,
      store: new FileRunStore(stateDirectory),
      artifacts: new TestFileArtifacts(),
      workflow: { id: "aidd", version: "1" },
      runnerImageDigest: config.runnerImage,
      adapterVersions: { issue: "shadow-test", runner: "shadow-test" },
      limits: config.limits,
      workspace: () => ({
        working_dir: join(directory, "shadow", "workspace"),
        branch: "aidd/shadow",
        artifact_dir: artifactDirectory,
      }),
      createRunId: () => "run-shadow",
    });

    const exitCode = await runCli(["dry-run"], {
      load: async () => config,
      compose: () => ({ controller, stateDirectory, shadow }),
      stderr: captureStream().stream,
      stdout: captureStream().stream,
    });

    expect(exitCode).toBe(expectedExitCode);
    expect(JSON.parse(await readFile(join(artifactDirectory, "predicted-result.json"), "utf8"))).toEqual({
      terminal_status: "blocked",
      pr_body: null,
      total_cost: 0,
      validation_summary: "blocked",
    });
  });
});

describe("cutover command gate", () => {
  it("blocks new production dispatch after composition when cutover approval is missing", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-gate-")));
    temporaryDirectories.push(directory);
    const stderr = captureStream();
    let composed = false;

    const exitCode = await runCli(["tick"], {
      load: async () => controllerConfigAt(directory),
      compose: () => {
        composed = true;
        return {
          controller: { tick: async () => { throw new Error("must not dispatch"); } } as never,
          stateDirectory: join(directory, "production", "runs"),
        };
      },
      stderr: stderr.stream,
    });

    expect(exitCode).toBe(1);
    expect(stderr.text()).toContain("cutover approval");
    expect(composed).toBe(true);
  });

  it("reconciles cleanup-pending runs even when cutover approval is missing", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-gate-recovery-")));
    temporaryDirectories.push(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "run-1.json"), JSON.stringify({
      run_id: "run-1",
      state: "blocked",
      state_changed_at: "2026-08-01T00:00:00.000Z",
      runner_cleanup_completed: false,
    }));
    await writeFile(join(stateDirectory, "run-2.json"), JSON.stringify({
      run_id: "run-2",
      state: "retry_wait",
      state_changed_at: "2026-08-01T00:00:01.000Z",
      runner_cleanup_completed: true,
    }));
    const calls: string[] = [];

    const exitCode = await runCli(["tick"], {
      load: async () => controllerConfigAt(directory),
      compose: () => ({
        controller: {
          reconcile: async (runId: string) => { calls.push(`reconcile:${runId}`); },
          retry: async (runId: string) => { calls.push(`retry:${runId}`); },
          tick: async () => { calls.push("tick"); },
        } as never,
        stateDirectory,
      }),
      stderr: captureStream().stream,
    });

    expect(exitCode).toBe(1);
    expect(calls).toEqual(["reconcile:run-1"]);
  });

  it("exposes the four-fixture verifier as a controller command", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-verify-cutover-")));
    temporaryDirectories.push(directory);
    const stdout = captureStream();
    let invoked = false;

    const exitCode = await runCli(["verify-cutover"], {
      load: async () => controllerConfigAt(directory),
      stdout: stdout.stream,
      verifyCutover: async () => {
        invoked = true;
        return {
          schema_version: 1 as const,
          verifier_version: 1 as const,
          comparison_contract_version: 1 as const,
          runner_image: `sha256:${"a".repeat(64)}`,
          legacy_image: `sha256:${"b".repeat(64)}`,
          fixture_suite_sha256: `sha256:${"c".repeat(64)}`,
          verified_at: "2026-08-01T00:00:00.000Z",
          fixtures: [
            { name: "clear-s" as const, equal: true as const, modular_exit_code: 0 as const, legacy_exit_code: 0 },
            { name: "ambiguous-s" as const, equal: true as const, modular_exit_code: 0 as const, legacy_exit_code: 0 },
            { name: "design-blocked-m" as const, equal: true as const, modular_exit_code: 0 as const, legacy_exit_code: 1 },
            { name: "runner-crash" as const, equal: true as const, modular_exit_code: 0 as const, legacy_exit_code: 70 },
          ],
        };
      },
    });

    expect(exitCode).toBe(0);
    expect(invoked).toBe(true);
    expect(JSON.parse(stdout.text())).toMatchObject({ schema_version: 1, fixtures: expect.any(Array) });
  });
});

describe("scheduled tick locking", () => {
  it("runs only one controller tick when launchd invocations overlap", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-lock-")));
    temporaryDirectories.push(directory);
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let starts = 0;
    const first = withTickLock(directory, async () => { starts += 1; await blocked; });
    await until(() => starts === 1);

    const secondRan = await withTickLock(directory, async () => { starts += 1; });
    unblock?.();
    const firstRan = await first;

    expect({ firstRan, secondRan, starts }).toEqual({ firstRan: true, secondRan: false, starts: 1 });
  });

  it("reclaims a lock whose live PID belongs to a different process incarnation", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-pid-reuse-")));
    temporaryDirectories.push(directory);
    const lock = join(directory, "tick.lock");
    await mkdir(lock, { mode: 0o700 });
    await writeFile(join(lock, "owner.json"), JSON.stringify({
      pid: process.pid,
      token: "stale-token",
      created_at: "2026-08-01T00:00:00.000Z",
      process_started_at: "old-process-start",
      boot_id: "boot-1",
    }), { mode: 0o600 });
    let ran = false;

    const acquired = await withTickLock(directory, async () => { ran = true; }, {
      now: () => new Date("2026-08-01T00:00:01.000Z"),
      processIdentity: async () => ({ process_started_at: "new-process-start", boot_id: "boot-1" }),
      staleAfterMs: 60_000,
    });

    expect({ acquired, ran }).toEqual({ acquired: true, ran: true });
  });

  it("elects only one concurrent claimant to reclaim a stale lock", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-stale-lock-race-")));
    temporaryDirectories.push(directory);
    const lock = join(directory, "tick.lock");
    await mkdir(lock, { mode: 0o700 });
    await writeFile(join(lock, "owner.json"), JSON.stringify({
      pid: 999_999,
      token: "dead-token",
      created_at: "2026-08-01T00:00:00.000Z",
      process_started_at: "dead-process",
    }), { mode: 0o600 });
    let active = 0;
    let maximumActive = 0;
    const action = async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 20));
      active -= 1;
    };

    const results = await Promise.all([
      withTickLock(directory, action),
      withTickLock(directory, action),
      withTickLock(directory, action),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(maximumActive).toBe(1);
  });

  it("fails closed for a live PID whose identity cannot be verified", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-lock-age-")));
    temporaryDirectories.push(directory);
    const options = {
      now: () => new Date("2026-08-01T00:00:10.000Z"),
      processIdentity: async () => undefined,
      staleAfterMs: 5_000,
    };
    const recentLock = join(directory, "tick.lock");
    await mkdir(recentLock, { mode: 0o700 });
    await writeFile(join(recentLock, "owner.json"), JSON.stringify({
      pid: process.pid,
      token: "recent-token",
      created_at: "2026-08-01T00:00:08.000Z",
    }), { mode: 0o600 });

    const recentAcquired = await withTickLock(directory, async () => undefined, options);
    await rm(recentLock, { recursive: true, force: true });
    await mkdir(recentLock, { mode: 0o700 });
    await writeFile(join(recentLock, "owner.json"), JSON.stringify({
      pid: process.pid,
      token: "old-token",
      created_at: "2026-08-01T00:00:00.000Z",
    }), { mode: 0o600 });
    let oldRan = false;
    const oldAcquired = await withTickLock(directory, async () => { oldRan = true; }, options);

    expect({ recentAcquired, oldAcquired, oldRan }).toEqual({
      recentAcquired: false,
      oldAcquired: false,
      oldRan: false,
    });
  });

  it("uses the safe-age fallback for a malformed lock with no valid PID", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-malformed-lock-age-")));
    temporaryDirectories.push(directory);
    const lock = join(directory, "tick.lock");
    await mkdir(lock, { mode: 0o700 });
    await writeFile(join(lock, "owner.json"), "not-json", { mode: 0o600 });
    const old = new Date("2026-08-01T00:00:00.000Z");
    await utimes(lock, old, old);
    let ran = false;

    const acquired = await withTickLock(directory, async () => { ran = true; }, {
      now: () => new Date("2026-08-01T00:00:10.000Z"),
      processIdentity: async () => undefined,
      staleAfterMs: 5_000,
    });

    expect({ acquired, ran }).toEqual({ acquired: true, ran: true });
  });

  it("uses a conservative age fallback for a persisted legacy owner without identity metadata", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-legacy-lock-age-")));
    temporaryDirectories.push(directory);
    const lock = join(directory, "tick.lock");
    await mkdir(lock, { mode: 0o700 });
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "legacy-token" }), { mode: 0o600 });
    const old = new Date("2026-08-01T00:00:00.000Z");
    await utimes(lock, old, old);
    let ran = false;

    const acquired = await withTickLock(directory, async () => { ran = true; }, {
      now: () => new Date("2026-08-02T00:00:01.000Z"),
      processIdentity: async () => undefined,
      staleAfterMs: 24 * 60 * 60 * 1000,
    });

    expect({ acquired, ran }).toEqual({ acquired: true, ran: true });
  });

  it("separates recovery from retry and new dispatch", async () => {
    const calls: string[] = [];
    const controller = {
      reconcile: async (runId: string) => { calls.push(`reconcile:${runId}`); },
      retry: async (runId: string) => { calls.push(`retry:${runId}`); },
      tick: async () => { calls.push("tick"); },
    };

    await reconcileExistingRuns(controller, [
      { run_id: "run-1", state: "running" },
      { run_id: "run-2", state: "succeeded" },
      { run_id: "run-3", state: "collecting" },
      { run_id: "run-4", state: "retry_wait" },
      { run_id: "run-5", state: "blocked", runner_cleanup_completed: false },
      { run_id: "run-6", state: "succeeded", runner_cleanup_completed: false },
      { run_id: "run-7", state: "failed", runner_cleanup_completed: true },
    ]);

    expect(calls).toEqual([
      "reconcile:run-1",
      "reconcile:run-3",
      "reconcile:run-5",
      "reconcile:run-6",
    ]);

    await resumeRetryWaitRuns(controller, [
      { run_id: "run-1", state: "running" },
      { run_id: "run-4", state: "retry_wait" },
    ]);
    expect(calls).toEqual([
      "reconcile:run-1",
      "reconcile:run-3",
      "reconcile:run-5",
      "reconcile:run-6",
      "retry:run-4",
    ]);
  });
});

describe("filesystem and repository boundaries", () => {
  it("rejects a symlink as the controller data directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-controller-data-"));
    temporaryDirectories.push(directory);
    const target = join(directory, "target");
    const link = join(directory, "link");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, link);

    await expect(ensureControllerDataDirectory(link)).rejects.toThrow("symbolic link");
  });

  it("rejects a checkout whose origin does not match the queued repository", async () => {
    const repository = await mkdtemp(join(tmpdir(), "aidd-controller-repository-"));
    temporaryDirectories.push(repository);
    await run("git", ["init", repository]);
    await run("git", ["-C", repository, "remote", "add", "origin", "git@github.com:other/repo.git"]);

    await expect(verifyWorkspaceRepository(repository, "owner/repo")).rejects.toThrow("does not match");
    await expect(verifyWorkspaceRepository(repository, "other/repo")).resolves.toBeUndefined();
  });

  it("creates and removes a self-contained checkout for each run", async () => {
    const repository = await mkdtemp(join(tmpdir(), "aidd-controller-source-"));
    const worktreeRoot = await mkdtemp(join(tmpdir(), "aidd-controller-worktrees-"));
    temporaryDirectories.push(repository, worktreeRoot);
    await run("git", ["init", "-b", "main", repository]);
    await run("git", ["-C", repository, "config", "user.email", "test@example.test"]);
    await run("git", ["-C", repository, "config", "user.name", "Test"]);
    await writeFile(join(repository, "README.md"), "base\n");
    await run("git", ["-C", repository, "add", "README.md"]);
    await run("git", ["-C", repository, "commit", "-m", "base"]);
    await run("git", ["-C", repository, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
    await run("git", ["-C", repository, "update-ref", "refs/remotes/origin/main", "HEAD"]);
    await run("git", ["-C", repository, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const manager = new GitWorkspaceManager({ "owner/repo": repository }, worktreeRoot);

    const first = await manager.prepare({ repository: "owner/repo", runId: "run-1", branch: "aidd/owner-repo-1-run-1" });
    const second = await manager.prepare({ repository: "owner/repo", runId: "run-2", branch: "aidd/owner-repo-1-run-2" });

    expect(first).not.toBe(second);
    await expect(stat(join(first, "README.md"))).resolves.toBeDefined();
    expect((await stat(join(first, ".git"))).isDirectory()).toBe(true);
    await manager.cleanup("run-1");
    await expect(stat(first)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(second)).resolves.toBeDefined();
    const retried = await manager.prepare({ repository: "owner/repo", runId: "run-1", branch: "aidd/owner-repo-1-run-1" });
    await expect(stat(join(retried, "README.md"))).resolves.toBeDefined();
  });
});

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  if (!condition()) throw new Error("condition not reached");
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile(command, arguments_, (error) => error === null ? resolve() : reject(error)));
}

class RecordingIssueSource implements IssueSource {
  readonly mutations: string[] = [];
  private readonly task: TaskRef = { provider: "github", repository: "owner/repo", issue_number: 1 };
  async listQueued(): Promise<TaskRef[]> { return [this.task]; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "T", body: "B", comments: [] }; }
  async markRunning(): Promise<void> { this.mutations.push("running"); }
  async markQueued(): Promise<void> { this.mutations.push("queued"); }
  async markNeedsInfo(): Promise<void> { this.mutations.push("needs-info"); }
  async markBlocked(): Promise<void> { this.mutations.push("blocked"); }
  async publishPullRequest(_task: TaskRef, _input: PullRequestInput): Promise<string> { this.mutations.push("pr"); return "https://example.test/pr/1"; }
  async markDone(): Promise<void> { this.mutations.push("done"); }
}

function controllerConfigAt(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    controllerGithubToken: "controller-token",
    runnerGithubToken: "runner-token",
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: [],
    proxyImage: "proxy:latest",
    containerRuntime: "docker",
    containerMemory: "1g",
    containerPidsLimit: 64,
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
  };
}

function captureStream(): { stream: Writable; text: () => string } {
  let contents = "";
  return {
    stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }),
    text: () => contents,
  };
}

async function initializeMappedRepository(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", directory]);
  await run("git", ["-C", directory, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
}

class TestFileArtifacts implements RunArtifacts {
  async writeRequest(request: RunRequest): Promise<string> {
    await mkdir(request.workspace.artifact_dir, { recursive: true });
    const path = join(request.workspace.artifact_dir, "request.json");
    await writeFile(path, `${JSON.stringify(request)}\n`);
    return path;
  }
  async readResult(): Promise<unknown> { return undefined; }
  async writeResult(_result: RunResult): Promise<void> {}
}
