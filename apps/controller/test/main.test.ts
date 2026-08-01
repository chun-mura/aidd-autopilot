import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IssueContext, IssueSource, PullRequestInput, TaskRef } from "@aidd-autopilot/core";
import { loadConfig } from "../src/config.js";
import { compareArtifacts, controllerDefaultEgressDomains, ensureControllerDataDirectory, GitWorkspaceManager, reconcileBeforeTick, ShadowIssueSource, verifyWorkspaceRepository, withTickLock } from "../src/main.js";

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

  it("reconciles durable in-flight runs before dispatching a new task", async () => {
    const calls: string[] = [];
    const controller = {
      reconcile: async (runId: string) => { calls.push(`reconcile:${runId}`); },
      retry: async (runId: string) => { calls.push(`retry:${runId}`); },
      tick: async () => { calls.push("tick"); },
    };

    await reconcileBeforeTick(controller, [
      { run_id: "run-1", state: "running" },
      { run_id: "run-2", state: "succeeded" },
      { run_id: "run-3", state: "collecting" },
      { run_id: "run-4", state: "retry_wait" },
    ]);

    expect(calls).toEqual(["reconcile:run-1", "reconcile:run-3", "retry:run-4", "tick"]);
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
