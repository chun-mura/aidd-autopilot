import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Controller, FileRunStore, PullRequestHeadMovedError, type IssueContext, type IssueSource, type PullRequestInput, type RunArtifacts, type RepositoryConfigResolution, type RunnerLauncher, type TaskRef } from "@aidd-autopilot/core";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { testGitHubApp, testGitHubAppKeyPem } from "../../../fixtures/github-app.js";
import { loadConfig, readGitHubAppPrivateKey, type ControllerConfig } from "../src/config.js";
import { readPreparedBase, writeRunProgress } from "@aidd-autopilot/platform-docker";
import { workspacePathFor } from "../src/run-paths.js";
import { adoptRuns, composeController, controllerDefaultEgressDomains, ensureControllerDataDirectory, GitWorkspaceManager, prepareBaseBundle, runCli, runNeedsWorker, ShadowIssueSource, verifyWorkspaceRepository, withTickLock } from "../src/main.js";
import { runLockPath, withRunLock } from "../src/run-worker.js";

const temporaryDirectories: string[] = [];
// The fixture images are fictional, so the dispatch image check is stubbed here. The real check runs in the docker drill.
const imagesPinned = async () => undefined;
// The Docker host is fictional too: a host large enough for any test config.
const hostFits = async () => ({ cpus: 64, memoryBytes: 1024 ** 4 });

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function configFile(overrides: Record<string, unknown> = {}, keyMode = 0o600): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-controller-config-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "config.json");
  const keyPath = join(directory, "github-app-key");
  await writeFile(keyPath, testGitHubAppKeyPem(), { mode: keyMode });
  await chmod(keyPath, keyMode);
  const owners = [...new Set(((overrides.repositories ?? ["owner/repo"]) as string[]).map((repository) => repository.split("/")[0]!))];
  await writeFile(path, `${JSON.stringify({
    repositories: ["owner/repo"],
    github_app: { app_id: 123, private_key_path: keyPath, installations: Object.fromEntries(owners.map((owner, index) => [owner, 456 + index])) },
    runner_model_token: "model-token",
    runner_model_auth_mode: "oauth",
    runner_image: "registry.example/aidd-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    repository_workspaces: { "owner/repo": "/work/repo" },
    repository_model_data_policies: { "owner/repo": modelDataPolicy() },
    data_directory: "/private/controller",
    egress: "allowlist",
    egress_allowlist: { publish: ["api.github.com"] },
    proxy_image: `registry.example/aidd-proxy@sha256:${"f".repeat(64)}`,
    container_runtime: process.execPath,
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
  it("loads a mode-0600 config with the GitHub App and a separate model credential", async () => {
    const config = await loadConfig(await configFile());

    expect(config.githubApp.appId).toBe(123);
    expect(config.githubApp.installations).toEqual({ owner: 456 });
    expect(config.githubApp.privateKeyPath).toMatch(/github-app-key$/);
    expect(JSON.stringify(config)).not.toContain("PRIVATE KEY");
    expect(config.runnerModelToken).toBe("model-token");
    expect(config.limits.max_attempts).toBe(2);
  });

  it.each(["controller_github_token", "runner_github_token", "runner_github_token_expires_at"])("rejects the removed PAT key %s", async (key) => {
    await expect(loadConfig(await configFile({ [key]: "value" }))).rejects.toThrow(`unknown configuration key: ${key}`);
  });

  it("loads the config without reading the key file, so a bad key does not stop the operator commands", async () => {
    const path = await configFile({}, 0o644);
    const app = (privateKeyPath: string) => ({ github_app: { app_id: 123, private_key_path: privateKeyPath, installations: { owner: 456 } } });

    await expect(loadConfig(path)).resolves.toBeDefined();
    await expect(loadConfig(await configFile(app(join(path, "..", "missing"))))).resolves.toBeDefined();
    await expect(loadConfig(await configFile(app("relative/key")))).rejects.toThrow("absolute");
  });

  it.each([0o640, 0o604, 0o644])("refuses a GitHub App private key file with mode %o", async (mode) => {
    const path = await configFile({}, mode);
    await expect(readGitHubAppPrivateKey(join(path, "..", "github-app-key"))).rejects.toThrow("owner-only");
  });

  it("reads an owner-only RSA private key, also a read-only one", async () => {
    const path = await configFile({}, 0o400);
    const key = await readGitHubAppPrivateKey(join(path, "..", "github-app-key"));
    expect(key.type).toBe("private");
    expect(key.asymmetricKeyType).toBe("rsa");
  });

  it("refuses a GitHub App private key path that is a symbolic link, missing, or not a private key", async () => {
    const path = await configFile();
    const directory = join(path, "..");
    const link = join(directory, "key-link");
    await symlink(join(directory, "github-app-key"), link);
    const notKey = join(directory, "not-a-key");
    await writeFile(notKey, "hello", { mode: 0o600 });

    await expect(readGitHubAppPrivateKey(link)).rejects.toThrow("private_key_path");
    await expect(readGitHubAppPrivateKey(join(directory, "missing"))).rejects.toThrow("private_key_path");
    await expect(readGitHubAppPrivateKey(notKey)).rejects.toThrow("RSA private key");
  });

  it("requires a positive integer app id and exactly one installation for every repository owner", async () => {
    const keyed = async (githubApp: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const path = await configFile();
      return configFile({ github_app: { private_key_path: join(path, "..", "github-app-key"), ...githubApp }, ...extra });
    };
    await expect(loadConfig(await keyed({ app_id: "123", installations: { owner: 456 } }))).rejects.toThrow("app_id");
    await expect(loadConfig(await keyed({ app_id: 0, installations: { owner: 456 } }))).rejects.toThrow("app_id");
    await expect(loadConfig(await keyed({ app_id: 123, installations: {} }))).rejects.toThrow("installations");
    await expect(loadConfig(await keyed({ app_id: 123, installations: { owner: 456, stranger: 1 } }))).rejects.toThrow("installations");
    await expect(loadConfig(await keyed({ app_id: 123, installations: { owner: -1 } }))).rejects.toThrow("installations.owner");
    await expect(loadConfig(await keyed({ app_id: 123, installations: { owner: 456 }, client_secret: "x" }))).rejects.toThrow("github_app has unknown key");
    await expect(loadConfig(await keyed({ app_id: 123, installations: { owner: 456, other: 789 } }, {
      repositories: ["owner/repo", "other/repo"],
      repository_workspaces: { "owner/repo": "/work/repo", "other/repo": "/work/other" },
      repository_model_data_policies: { "owner/repo": modelDataPolicy(), "other/repo": modelDataPolicy() },
    }))).resolves.toMatchObject({ githubApp: { installations: { owner: 456, other: 789 } } });
    await expect(loadConfig(await configFile({ github_app: undefined }))).rejects.toThrow("github_app");
  });

  it("rejects a config readable by group or other users", async () => {
    const path = await configFile();
    await chmod(path, 0o640);

    await expect(loadConfig(path)).rejects.toThrow("mode 0600");
  });

  it("rejects a missing runner_model_token", async () => {
    await expect(loadConfig(await configFile({ runner_model_token: "" }))).rejects.toThrow("credential");
  });

  it("requires an explicit workspace mapping for every configured repository", async () => {
    await expect(loadConfig(await configFile({ repositories: ["owner/repo", "other/repo"] }))).rejects.toThrow("workspace mapping");
    await expect(loadConfig(await configFile({
      repositories: ["owner/repo", "other/repo"],
      repository_workspaces: { "owner/repo": "/work/repo", "other/repo": "/work/other" },
      repository_model_data_policies: { "owner/repo": modelDataPolicy(), "other/repo": modelDataPolicy() },
    }))).resolves.toMatchObject({
      repositoryWorkspaces: { "owner/repo": "/work/repo", "other/repo": "/work/other" },
    });
  });

  it("requires a model data policy for every repository and rejects malformed policies", async () => {
    await expect(loadConfig(await configFile({ repository_model_data_policies: undefined }))).rejects.toThrow("repository_model_data_policies");
    await expect(loadConfig(await configFile({
      repositories: ["owner/repo", "other/repo"],
      repository_workspaces: { "owner/repo": "/work/repo", "other/repo": "/work/other" },
    }))).rejects.toThrow("repository_model_data_policies");
    await expect(loadConfig(await configFile({
      repository_model_data_policies: { "owner/repo": { ...modelDataPolicy(), approved_on: "2026-02-30" } },
    }))).rejects.toThrow("approved_on");
    await expect(loadConfig(await configFile({
      repository_model_data_policies: { "owner/repo": { classification: "internal", approved_on: "2026-11-01" } },
    }))).rejects.toThrow("approved_by");
    await expect(loadConfig(await configFile({
      repository_model_data_policies: { "owner/repo": { ...modelDataPolicy(), extra: true } },
    }))).rejects.toThrow("extra");
  });

  it("defaults the follow-up policy from the task budget and validates a declared one", async () => {
    await expect(loadConfig(await configFile({ max_usd_per_task: 4 }))).resolves.toMatchObject({
      followUp: { review: true, ci: true, max_runs_per_pull_request: 3, max_usd_per_pull_request: 4, max_consecutive_failures: 2, poll_interval_seconds: 300 },
    });
    await expect(loadConfig(await configFile({ follow_up: { review: false, max_runs_per_pull_request: 1, poll_interval_seconds: 60 } })))
      .resolves.toMatchObject({ followUp: { review: false, max_runs_per_pull_request: 1, poll_interval_seconds: 60 } });
    await expect(loadConfig(await configFile({ follow_up: { max_runs_per_pull_request: 0 } }))).rejects.toThrow("follow_up.max_runs_per_pull_request");
    await expect(loadConfig(await configFile({ follow_up: { ci: false } }))).resolves.toMatchObject({ followUp: { ci: false, review: true } });
    await expect(loadConfig(await configFile({ follow_up: { ci: "yes" } }))).rejects.toThrow("follow_up.ci must be a boolean");
    await expect(loadConfig(await configFile({ follow_up: { checks: true } }))).rejects.toThrow("follow_up has unknown key: checks");
  });

  it("rejects unknown top-level configuration keys", async () => {
    await expect(loadConfig(await configFile({ egres: "allowlist" }))).rejects.toThrow("unknown configuration key: egres");
  });

  it("takes the webhook only as an absolute file path, with optional event types", async () => {
    await expect(loadConfig(await configFile())).resolves.not.toHaveProperty("notifications");
    await expect(loadConfig(await configFile({ notifications: { webhook_url_file: "/private/webhook-url" } })))
      .resolves.toMatchObject({ notifications: { webhookUrlFile: "/private/webhook-url" } });
    await expect(loadConfig(await configFile({ notifications: { webhook_url_file: "/private/webhook-url", events: ["blocked", "needs_info", "blocked"] } })))
      .resolves.toMatchObject({ notifications: { events: ["blocked", "needs_info"] } });
    await expect(loadConfig(await configFile({ notifications: { webhook_url_file: "relative/url" } }))).rejects.toThrow("absolute");
    await expect(loadConfig(await configFile({ notifications: { webhook_url: "https://hooks.example.test/x" } }))).rejects.toThrow("notifications has unknown key: webhook_url");
    await expect(loadConfig(await configFile({ notifications: { webhook_url_file: "/private/webhook-url", events: ["merged"] } }))).rejects.toThrow("notifications.events");
    await expect(loadConfig(await configFile({ notifications: { webhook_url_file: "/private/webhook-url", events: [] } }))).rejects.toThrow("notifications.events");
  });

  it("keeps knowledge proposals off unless knowledge_proposals is true", async () => {
    await expect(loadConfig(await configFile())).resolves.toMatchObject({ knowledgeProposals: false });
    await expect(loadConfig(await configFile({ knowledge_proposals: true }))).resolves.toMatchObject({ knowledgeProposals: true });
    await expect(loadConfig(await configFile({ knowledge_proposals: "yes" }))).rejects.toThrow("knowledge_proposals must be a boolean");
  });

  it("accepts stage-scoped egress allowlists and rejects other shapes", async () => {
    await expect(loadConfig(await configFile({ egress_allowlist: ["api.github.com"] }))).rejects.toThrow("egress_allowlist");
    await expect(loadConfig(await configFile({ egress_allowlist: { build: ["example.com"] } }))).rejects.toThrow("egress_allowlist");
    await expect(loadConfig(await configFile({ egress_allowlist: { deps: ["not a domain"] } }))).rejects.toThrow("egress_allowlist");
    await expect(loadConfig(await configFile({ egress_allowlist: { deps: ["registry.example.test"], agent: [], publish: ["git.example.test"] } })))
      .resolves.toMatchObject({
        egressAllowlist: { deps: ["registry.example.test"], agent: [], publish: ["git.example.test"] },
      });
    await expect(loadConfig(await configFile({ egress_allowlist: undefined }))).resolves.toMatchObject({
      egressAllowlist: { deps: [], agent: [], publish: [] },
    });
  });

  it("exposes container, workspace, and ingest bounds with defaults", async () => {
    await expect(loadConfig(await configFile())).resolves.toMatchObject({
      containerCpus: 2,
      workspaceSize: "2g",
      tmpSize: "512m",
      outputSize: "768m",
      maxArtifactBytes: 64 * 1024 * 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      maxArtifactFiles: 2000,
      ingestTimeoutSeconds: 120,
    });
    await expect(loadConfig(await configFile({
      container_cpus: 0.5,
      workspace_size: "4g",
      tmp_size: "1024m",
      output_size: "128m",
      max_artifact_bytes: 1024,
      max_artifact_files: 10,
      ingest_timeout_seconds: 30,
    }))).resolves.toMatchObject({
      containerCpus: 0.5,
      workspaceSize: "4g",
      tmpSize: "1024m",
      outputSize: "128m",
      maxArtifactBytes: 1024,
      maxArtifactFiles: 10,
      ingestTimeoutSeconds: 30,
    });
  });

  it("accepts a byte suffix in Docker sizes and passes Docker a form it understands", async () => {
    await expect(loadConfig(await configFile({ workspace_size: "4096b" }))).resolves.toMatchObject({ workspaceSize: "4096" });
    await expect(loadConfig(await configFile({ container_memory: "2G" }))).resolves.toMatchObject({ containerMemory: "2G" });
  });

  it.each([
    ["container_cpus", 0],
    ["container_cpus", "2"],
    ["workspace_size", "2gb"],
    ["workspace_size", 2048],
    ["tmp_size", ""],
    ["output_size", "0m"],
    ["max_artifact_bytes", 1.5],
    ["max_artifact_files", 0],
    ["ingest_timeout_seconds", -1],
  ])("rejects an invalid %s", async (field, value) => {
    await expect(loadConfig(await configFile({ [field]: value }))).rejects.toThrow(field);
  });

  it("requires an explicit runner model authentication mode", async () => {
    await expect(loadConfig(await configFile({ runner_model_auth_mode: "cookie" }))).rejects.toThrow("runner_model_auth_mode");
    await expect(loadConfig(await configFile({ runner_model_auth_mode: "api_key" }))).resolves.toMatchObject({ runnerModelAuthMode: "api_key" });
  });

  it("rejects an unpinned runner image", async () => {
    await expect(loadConfig(await configFile({ runner_image: "aidd-runner:latest" }))).rejects.toThrow("digest");
  });

  it("rejects a mutable proxy image tag", async () => {
    await expect(loadConfig(await configFile({ proxy_image: "aidd-proxy:latest" }))).rejects.toThrow("proxy_image");
  });

  it("requires and canonicalizes an absolute executable container runtime", async () => {
    await expect(loadConfig(await configFile({ container_runtime: "docker" }))).rejects.toThrow("absolute");
    const directory = await mkdtemp(join(tmpdir(), "aidd-runtime-"));
    temporaryDirectories.push(directory);
    const link = join(directory, "docker");
    await symlink(process.execPath, link);

    await expect(loadConfig(await configFile({ container_runtime: link }))).resolves.toMatchObject({
      containerRuntime: await realpath(process.execPath),
      containerRuntimeArgv0: "docker",
    });
    const inert = join(directory, "not-executable");
    await writeFile(inert, "no\n", { mode: 0o600 });
    await expect(loadConfig(await configFile({ container_runtime: inert }))).rejects.toThrow("executable");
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

describe("shadow execution", () => {
  it("records predicted mutations without changing the issue or creating a PR", async () => {
    const real = new RecordingIssueSource();
    const shadow = new ShadowIssueSource(real);
    const task = (await shadow.listQueued())[0]!;

    await shadow.markRunning(task);
    await shadow.publishPullRequest(task, { branch: "aidd/1", base: "main", title: "T", body: "B", idempotency_key: "run-1" });
    await shadow.markDone(task, "shadow://pull-request/run-1", "run-1");

    expect(real.mutations).toEqual([]);
    expect(shadow.predictedTerminalResult()).toEqual({ state: "succeeded", pr_body: "B" });
  });

  it("predicts the size-conflict block of a tick without writing it to the real source", async () => {
    class ConflictOnlyIssueSource extends RecordingIssueSource {
      override async listQueued(): Promise<TaskRef[]> { return []; }
      override async listSizeConflicts(): Promise<TaskRef[]> {
        return [{ provider: "github", repository: "owner/repo", issue_number: 2 }];
      }
    }
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-shadow-conflict-")));
    temporaryDirectories.push(directory);
    const real = new ConflictOnlyIssueSource();
    const shadow = new ShadowIssueSource(real);
    const controller = new Controller({
      issue: shadow,
      runner: {
        launch: async () => { throw new Error("no run is expected"); },
        collect: async () => { throw new Error("no run is expected"); },
        cleanup: async () => undefined,
      },
      store: new FileRunStore(join(directory, "runs")),
      artifacts: new TestFileArtifacts(),
      workflow: { id: "aidd", version: "1" },
      runnerImageDigest: "sha256:shadow",
      adapterVersions: { issue: "shadow-test", runner: "shadow-test" },
      limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 },
      workspace: () => ({ working_dir: join(directory, "workspace"), branch: "aidd/shadow", artifact_dir: directory }),
      modelDataPolicy: () => modelDataPolicy(),
      splitMessages: aiddSplitMessages,
    });

    await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 });

    expect(real.mutations).toEqual([]);
    expect(shadow.predictedTerminalResult()).toEqual({
      state: "blocked",
      message: "Issue has conflicting size labels (aidd:size-*). Keep exactly one size label, then requeue.",
    });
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
      modelDataPolicy: () => modelDataPolicy(),
      splitMessages: aiddSplitMessages,
      createRunId: () => "run-shadow",
    });

    const exitCode = await runCli(["dry-run"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller,
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
        pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
        stateDirectory,
        shadow,
      }),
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

describe("production command gate", () => {
  it("keeps composition and status working with an undersized output_size, and refuses dispatch naming the keys", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-size-gate-")));
    temporaryDirectories.push(directory);
    const config = { ...controllerConfigAt(directory), outputSize: "256m" };

    expect(() => composeController(config)).not.toThrow();
    expect(composeController(config).repositoryConfigs).toBeDefined();
    const status = captureStream();
    await expect(runCli(["status", "--json"], { load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, stdout: status.stream, stderr: captureStream().stream })).resolves.toBe(0);
    expect(JSON.parse(status.text())).toEqual([]);

    for (const command of ["tick", "dry-run"] as const) {
      const result = await runGate(command, config);
      expect(result.exitCode).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.stderr).toContain("output_size");
      expect(result.stderr).toContain("max_bundle_bytes");
      expect(result.stderr).toContain("max_artifact_bytes");
    }
  });

  it("reconciles cleanup before the production allowlist gate blocks dispatch", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-release-gate-")));
    temporaryDirectories.push(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "run-1.json"), JSON.stringify({
      run_id: "run-1",
      state: "blocked",
      state_changed_at: "2026-08-01T00:00:00.000Z",
      runner_cleanup_completed: false,
    }));
    const calls: string[] = [];
    const stderr = captureStream();
    const config = { ...controllerConfigAt(directory), egress: "open" as const };

    const exitCode = await runCli(["tick"], {
      load: async () => config as unknown as ControllerConfig, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller: {
          advance: async (runId: string) => { calls.push(`advance:${runId}`); },
          dispatch: async () => { calls.push("dispatch"); return []; },
        } as never,
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
        pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
        stateDirectory,
      }),
      stderr: stderr.stream,
    });

    expect(exitCode).toBe(1);
    expect(calls).toEqual(["advance:run-1"]);
    expect(stderr.text()).toContain("allowlist");
  });

  it.each([
    "target branch does not require pull requests",
    "target branch is missing",
    "active branch rules are inaccessible",
  ])("reconciles terminal cleanup but blocks retry and dispatch when %s", async (gateFailure) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-branch-gate-")));
    temporaryDirectories.push(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "cleanup.json"), JSON.stringify({
      run_id: "run-cleanup",
      state: "succeeded",
      state_changed_at: "2026-08-01T00:00:00.000Z",
      runner_cleanup_completed: false,
    }));
    await writeFile(join(stateDirectory, "retry.json"), JSON.stringify({
      run_id: "run-retry",
      state: "retry_wait",
      state_changed_at: "2026-08-01T00:00:01.000Z",
      runner_cleanup_completed: true,
    }));
    const calls: string[] = [];
    const stderr = captureStream();
    const config = controllerConfigAt(directory);
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller: {
          advance: async (runId: string) => { calls.push(`advance:${runId}`); },
          dispatch: async () => { calls.push("dispatch"); return []; },
        } as never,
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
        pullRequestPolicy: {
          assertPullRequestRequired: async (repository: string, branch: string) => {
            calls.push(`protect:${repository}:${branch}`);
            throw new Error(gateFailure);
          },
        },
        stateDirectory,
      }),
      stderr: stderr.stream,
    });

    expect(exitCode).toBe(1);
    expect(calls).toEqual(["advance:run-cleanup", "protect:owner/repo:main"]);
    expect(stderr.text()).toContain(gateFailure);
  });

  it("quarantines a truncated RunRecord and still reconciles, dispatches, and reports status", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-corrupt-record-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    const truncated = "{\"run_id\":\"run-corrupt\",\"state\":\"runn";
    await writeFile(join(stateDirectory, "run-corrupt.json"), truncated, { mode: 0o600 });
    await writeFile(join(stateDirectory, "run-healthy.json"), JSON.stringify({
      run_id: "run-healthy",
      state: "running",
      state_changed_at: "2026-08-01T00:00:01.000Z",
      runner_cleanup_completed: false,
    }));
    const calls: string[] = [];
    const stderr = captureStream();
    const compose = () => ({
      controller: {
        advance: async (runId: string) => { calls.push(`advance:${runId}`); },
        dispatch: async () => { calls.push("dispatch"); return []; },
      } as never,
      repositoryConfigs: fixedRepositoryConfigs(config.repositories),
      pullRequestPolicy: {
        assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); },
      },
      stateDirectory,
    });

    const exitCode = await runCli(["tick"], { load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline", compose, stderr: stderr.stream, stdout: captureStream().stream });

    expect(exitCode).toBe(1);
    expect(calls).toEqual(["advance:run-healthy", "protect:owner/repo:main", "dispatch"]);
    expect(stderr.text()).toContain("run-corrupt");
    await expect(stat(join(stateDirectory, "run-corrupt.json"))).rejects.toThrow();
    const quarantined = join(stateDirectory, "run-corrupt.json.unreadable");
    expect(await readFile(quarantined, "utf8")).toBe(truncated);
    expect((await stat(quarantined)).mode & 0o777).toBe(0o600);

    const status = captureStream();
    const statusExitCode = await runCli(["status", "--json"], { load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, stdout: status.stream, stderr: captureStream().stream });
    expect(statusExitCode).toBe(0);
    expect(JSON.parse(status.text()).map((record: { run_id: string }) => record.run_id)).toEqual(["run-healthy"]);
  });

  it("shows each live run's stage and its elapsed time from the runner parent's progress file, and unknown otherwise", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-status-stage-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    const liveRecord = (runId: string, executionId: string) => ({
      run_id: runId,
      state: "running",
      state_changed_at: "2026-11-30T11:00:00.000Z",
      started_at: "2026-11-30T11:00:00.000Z",
      attempt: 1,
      workflow: { id: "aidd", version: "1" },
      runner_image_digest: `sha256:${"a".repeat(64)}`,
      adapter_versions: {},
      request: { run_id: executionId, task: { provider: "github", repository: "owner/repo", issue_number: 79 } },
    });
    await writeFile(join(stateDirectory, "run-known.json"), JSON.stringify(liveRecord("run-known", "exec-known")), { mode: 0o600 });
    await writeFile(join(stateDirectory, "run-invalid.json"), JSON.stringify(liveRecord("run-invalid", "exec-invalid")), { mode: 0o600 });
    await writeFile(join(stateDirectory, "run-absent.json"), JSON.stringify(liveRecord("run-absent", "exec-absent")), { mode: 0o600 });
    const workspaces = join(directory, "production", "workspaces");
    await mkdir(workspacePathFor(workspaces, "exec-known"), { recursive: true });
    await writeRunProgress(workspacePathFor(workspaces, "exec-known"), { stage: "agent", started_at: "2026-11-30T11:45:00.000Z" });
    await mkdir(workspacePathFor(workspaces, "exec-invalid"), { recursive: true });
    await writeFile(join(workspacePathFor(workspaces, "exec-invalid"), "progress.json"), "{\"stage\":\"implement\"}");
    const cli = async (arguments_: string[]) => {
      const stdout = captureStream();
      const exitCode = await runCli(arguments_, {
        load: async () => config, verifyImages: imagesPinned, hostResources: hostFits,
        now: () => new Date("2026-11-30T12:00:00.000Z"), stdout: stdout.stream, stderr: captureStream().stream,
      });
      return { exitCode, text: stdout.text() };
    };

    const json = await cli(["status", "--json"]);
    expect(json.exitCode).toBe(0);
    const progressById = Object.fromEntries((JSON.parse(json.text) as Array<{ run_id: string; progress: unknown }>).map((record) => [record.run_id, record.progress]));
    expect(progressById).toEqual({
      "run-known": { stage: "agent", stage_started_at: "2026-11-30T11:45:00.000Z", stage_elapsed_seconds: 900 },
      "run-invalid": null,
      "run-absent": null,
    });

    const table = await cli(["status"]);
    expect(table.exitCode).toBe(0);
    const row = (runId: string) => table.text.split("\n").find((line) => line.includes(runId));
    expect(row("run-known")).toMatch(/running\s+agent\s+15m\s+1h00m/);
    expect(row("run-invalid")).toMatch(/running\s+不明\s+不明/);
    expect(row("run-absent")).toMatch(/running\s+不明\s+不明/);
  });

  it("checks the ruleset on each repository's resolved base branch and skips invalid configs", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-gate-config-")));
    temporaryDirectories.push(directory);
    const base = controllerConfigAt(directory);
    const brokenWorkspace = join(directory, "source-broken");
    const config: ControllerConfig = {
      ...base,
      repositories: ["owner/repo", "owner/broken"],
      repositoryWorkspaces: { ...base.repositoryWorkspaces, "owner/broken": brokenWorkspace },
      repositoryModelDataPolicies: { ...base.repositoryModelDataPolicies, "owner/broken": modelDataPolicy() },
    };
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await initializeMappedRepository(base.repositoryWorkspaces["owner/repo"]!);
    await mkdir(brokenWorkspace, { recursive: true });
    await run("git", ["init", "-q", "-b", "main", brokenWorkspace]);
    await run("git", ["-C", brokenWorkspace, "remote", "add", "origin", "git@github.com:owner/broken.git"]);
    const calls: string[] = [];

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller: {
          advance: async () => undefined,
          dispatch: async () => { calls.push("dispatch"); return []; },
        } as never,
        pullRequestPolicy: {
          assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); },
        },
        repositoryConfigs: {
          load: async () => new Map<string, RepositoryConfigResolution>([
            ["owner/repo", { ok: true, base_branch: "develop", limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 }, blob_sha: "b1" }],
            ["owner/broken", { ok: false, errors: ["bad"], blob_sha: "b2" }],
          ]),
        },
        stateDirectory,
      }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual(["protect:owner/repo:develop", "dispatch"]);
  });

  it.each([
    {
      name: "a retry_wait run pinned to a base branch of a repository whose config is now invalid",
      resolution: { ok: false, errors: ["bad"], blob_sha: "b2" } as RepositoryConfigResolution,
      request: { task: { repository: "owner/repo" }, workspace: { base_branch: "develop" } },
      expected: ["protect:owner/repo:develop", "dispatch"],
    },
    {
      name: "a legacy retry_wait run without base_branch",
      resolution: { ok: false, errors: ["bad"], blob_sha: "b2" } as RepositoryConfigResolution,
      request: { task: { repository: "owner/repo" }, workspace: {} },
      expected: ["protect:owner/repo:main", "dispatch"],
    },
    {
      name: "a retry_wait run pinned to the resolved base branch (checked once)",
      resolution: { ok: true, base_branch: "develop", limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 }, blob_sha: "b1" } as RepositoryConfigResolution,
      request: { task: { repository: "owner/repo" }, workspace: { base_branch: "develop" } },
      expected: ["protect:owner/repo:develop", "dispatch"],
    },
  ])("checks the ruleset before retry for $name", async ({ resolution, request, expected }) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-gate-retry-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    await writeFile(join(stateDirectory, "retry.json"), JSON.stringify({
      run_id: "run-retry",
      state: "retry_wait",
      state_changed_at: "2026-08-01T00:00:01.000Z",
      runner_cleanup_completed: true,
      request,
    }));
    const calls: string[] = [];

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller: {
          advance: async () => undefined,
          dispatch: async () => { calls.push("dispatch"); return []; },
        } as never,
        pullRequestPolicy: {
          assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); },
        },
        repositoryConfigs: { load: async () => new Map<string, RepositoryConfigResolution>([["owner/repo", resolution]]) },
        stateDirectory,
      }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual(expected);
  });

  it("checks the ruleset of the base branch an unfinished follow-up pinned", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-gate-follow-up-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    await writeFile(join(stateDirectory, "follow-up.json"), JSON.stringify({
      run_id: "run-follow-up",
      kind: "follow_up",
      state: "queued",
      state_changed_at: "2026-08-01T00:00:01.000Z",
      runner_cleanup_completed: false,
      request: { task: { repository: "owner/repo" }, workspace: { base_branch: "release" } },
    }));
    const calls: string[] = [];

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits,
      workers: async () => undefined,
      compose: () => ({
        controller: { advance: async () => undefined, dispatch: async () => { calls.push("dispatch"); return []; } } as never,
        pullRequestPolicy: { assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); } },
        repositoryConfigs: { load: async () => new Map<string, RepositoryConfigResolution>([["owner/repo", { ok: true, base_branch: "main", limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 }, blob_sha: null }]]) },
        stateDirectory,
      }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });

    expect(exitCode).toBe(0);
    expect(calls.sort()).toEqual(["dispatch", "protect:owner/repo:main", "protect:owner/repo:release"]);
  });

  it("refuses a RunRecord that lacks state_changed_at instead of crashing the ordering", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-untimed-record-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "run-untimed.json"), JSON.stringify({ run_id: "run-untimed", state: "running" }));
    await writeFile(join(stateDirectory, "run-healthy.json"), JSON.stringify({
      run_id: "run-healthy",
      state: "running",
      state_changed_at: "2026-08-01T00:00:01.000Z",
      runner_cleanup_completed: false,
    }));
    const calls: string[] = [];
    const stderr = captureStream();

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller: {
          advance: async (runId: string) => { calls.push(`advance:${runId}`); },
          dispatch: async () => { calls.push("dispatch"); return []; },
        } as never,
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
        pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
        stateDirectory,
      }),
      stderr: stderr.stream,
      stdout: captureStream().stream,
    });

    expect(exitCode).toBe(1);
    expect(calls).toEqual(["advance:run-healthy", "dispatch"]);
    expect(stderr.text()).toContain("run-untimed");
    expect(await readFile(join(stateDirectory, "run-untimed.json.unreadable"), "utf8")).toBe(JSON.stringify({ run_id: "run-untimed", state: "running" }));
  });

  it("reconciles existing runs but refuses dispatch when the GitHub App key file is not usable", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-key-gate-")));
    temporaryDirectories.push(directory);
    const keyPath = join(directory, "bad-key");
    await writeFile(keyPath, "not a key", { mode: 0o644 });
    await chmod(keyPath, 0o644);
    const base = controllerConfigAt(directory);
    const config = { ...base, githubApp: { ...base.githubApp, privateKeyPath: keyPath } };
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "run-live.json"), JSON.stringify({ run_id: "run-live", state: "running", state_changed_at: "2026-11-28T09:00:00Z" }));

    const result = await runGate("tick", config);

    expect(result.exitCode).toBe(1);
    expect(result.calls).toEqual(["advance:run-live"]);
    expect(result.stderr).toContain("Production dispatch refused: github_app.private_key_path must be owner-only");
  });

  it("keeps status, stop, resume, and prune working when the GitHub App key file is missing", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-key-ops-")));
    temporaryDirectories.push(directory);
    const base = controllerConfigAt(directory);
    const config = { ...base, githubApp: { ...base.githubApp, privateKeyPath: join(directory, "missing-key") } };
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    const cli = (arguments_: string[]) => runCli(arguments_, {
      load: async () => config,
      compose: (loaded) => ({ ...composeController(loaded), stateDirectory }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
      countLabeledResources: async () => 0,
      verifyImages: imagesPinned,
    });

    expect(await cli(["status", "--json"])).toBe(0);
    expect(await cli(["stop", "--reason", "key drill"])).toBe(0);
    expect(await cli(["resume"])).toBe(0);
    expect(await cli(["prune", "--older-than", "30"])).toBe(0);
  });

  it("refuses dispatch for a repository without an approved model data policy", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-policy-gate-")));
    temporaryDirectories.push(directory);
    const config = { ...controllerConfigAt(directory), repositoryModelDataPolicies: {} };

    const result = await runGate("tick", config);

    expect(result.exitCode).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.stderr).toContain("model_data_policy");
  });

  it("refuses dispatch when the container runtime is no longer executable", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-runtime-gate-")));
    temporaryDirectories.push(directory);
    const config = { ...controllerConfigAt(directory), containerRuntime: join(directory, "removed-docker") };

    const result = await runGate("tick", config);

    expect(result.exitCode).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.stderr).toContain("container_runtime is missing or not executable");
  });

  it("dry-run passes the same release gates as tick", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-dry-gate-")));
    temporaryDirectories.push(directory);
    const config = { ...controllerConfigAt(directory), egress: "open" as const };

    const result = await runGate("dry-run", config);

    expect(result.exitCode).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.stderr).toContain("allowlist");
  });

  it("dry-run takes the same tick lock before launching anything", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-dry-lock-")));
    temporaryDirectories.push(directory);
    const config = controllerConfigAt(directory);
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const held = withTickLock(directory, async () => { await blocked; });
    await new Promise((resolve) => setTimeout(resolve, 20));

    try {
      const result = await runGate("dry-run", config);

      expect(result.calls).toEqual([]);
    } finally {
      unblock?.();
      await held;
    }
  });

});

async function runGate(
  command: "tick" | "dry-run",
  config: ControllerConfig,
  options: { now?: Date } = {},
): Promise<{ exitCode: number; calls: string[]; stderr: string }> {
  const stateDirectory = join(config.dataDirectory, command === "dry-run" ? "shadow" : "production", "runs");
  await mkdir(stateDirectory, { recursive: true });
  const calls: string[] = [];
  const stderr = captureStream();
  const exitCode = await runCli([command], {
    load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
    compose: () => ({
      controller: {
        advance: async (runId: string) => { calls.push(`advance:${runId}`); },
        dispatch: async () => { calls.push("dispatch"); return []; },
      } as never,
      repositoryConfigs: fixedRepositoryConfigs(config.repositories),
      pullRequestPolicy: {
        assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); },
      },
      stateDirectory,
    }),
    stderr: stderr.stream,
    stdout: captureStream().stream,
    now: () => options.now ?? new Date("2026-11-28T10:00:00Z"),
  });
  return { exitCode, calls, stderr: stderr.text() };
}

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

  it("gives a worker to every run with work left, and leaves retry_wait runs to dispatch", () => {
    const needs = [
      { run_id: "run-0", state: "queued" },
      { run_id: "run-1", state: "running" },
      { run_id: "run-2", state: "succeeded" },
      { run_id: "run-3", state: "collecting" },
      { run_id: "run-4", state: "retry_wait" },
      { run_id: "run-5", state: "blocked", runner_cleanup_completed: false },
      { run_id: "run-6", state: "succeeded", runner_cleanup_completed: false },
      { run_id: "run-7", state: "failed", runner_cleanup_completed: true },
      { run_id: "run-8", state: "blocked", pending_notice: { kind: "blocked", code: "reconcile_failed", message: "notice" } },
    ] as const;

    expect(needs.filter((record) => runNeedsWorker(record)).map((record) => record.run_id))
      .toEqual(["run-0", "run-1", "run-3", "run-5", "run-6", "run-8"]);
  });
});

describe("adoption", () => {
  it("starts a worker only for runs whose run lock is free, and keeps going after one start fails", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-adopt-")));
    temporaryDirectories.push(directory);
    const stateDirectory = join(directory, "production", "runs");
    const started: string[] = [];
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const worker = withRunLock(runLockPath(stateDirectory, "run-owned"), async () => { locked?.(); await blocked; });
    await acquired;

    try {
      const records = [
        { run_id: "run-owned", state: "running" },
        { run_id: "run-orphan", state: "collecting" },
        { run_id: "run-broken", state: "starting" },
        { run_id: "run-queued", state: "queued", runner_cleanup_completed: false },
        { run_id: "run-queued-notice", state: "queued", pending_notice: { kind: "blocked", code: "reconcile_failed", message: "stop" } },
        { run_id: "run-done", state: "succeeded", runner_cleanup_completed: true },
      ] as const;
      const failures = await adoptRuns(stateDirectory, records, async (runId) => {
        started.push(runId);
        if (runId === "run-broken") throw new Error("worker did not start");
      }, "recovery");

      // Recovery never launches a queued run: that is a dispatch and waits for the gates.
      expect(started).toEqual(["run-orphan", "run-broken", "run-queued-notice"]);
      expect(failures.map(({ run_id, error }) => [run_id, (error as Error).message])).toEqual([["run-broken", "worker did not start"]]);

      started.length = 0;
      await adoptRuns(stateDirectory, records, async (runId) => { started.push(runId); }, "launch");
      expect(started).toEqual(["run-queued"]);
    } finally {
      unblock?.();
      await worker;
    }
  });
});

describe("per-run failure isolation", () => {
  it("still runs the release gates and dispatch when one run's reconciliation fails", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-run-isolation-")));
    temporaryDirectories.push(directory);
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "run-1.json"), JSON.stringify({
      run_id: "run-1",
      state: "running",
      state_changed_at: "2026-08-01T00:00:00.000Z",
      runner_cleanup_completed: false,
    }));
    const config = controllerConfigAt(directory);
    await initializeMappedRepository(config.repositoryWorkspaces["owner/repo"]!);
    const calls: string[] = [];
    const stderr = captureStream();

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned, hostResources: hostFits, workers: "inline",
      compose: () => ({
        controller: {
          advance: async (runId: string) => {
            calls.push(`advance:${runId}`);
            throw new Error("run-1 container unreachable");
          },
          dispatch: async () => { calls.push("dispatch"); return []; },
        } as never,
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
        pullRequestPolicy: {
          assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); },
        },
        stateDirectory,
      }),
      stderr: stderr.stream,
      stdout: captureStream().stream,
      now: () => new Date("2026-11-28T10:00:00Z"),
    });

    expect(exitCode).toBe(1);
    expect(calls).toEqual(["advance:run-1", "protect:owner/repo:main", "dispatch"]);
    expect(stderr.text()).toContain("run-1 container unreachable");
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

  it("prepares the base bundle from the requested base branch instead of the default branch", async () => {
    const remote = await mkdtemp(join(tmpdir(), "aidd-controller-remote-"));
    const repository = await mkdtemp(join(tmpdir(), "aidd-controller-source-"));
    const worktreeRoot = await mkdtemp(join(tmpdir(), "aidd-controller-worktrees-"));
    temporaryDirectories.push(remote, repository, worktreeRoot);
    await run("git", ["init", "-b", "main", remote]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "base"]);
    await run("git", ["-C", remote, "switch", "-c", "develop"]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "develop"]);
    const developSha = (await execText("git", ["-C", remote, "rev-parse", "HEAD"])).trim();
    await run("git", ["-C", remote, "switch", "main"]);
    await run("git", ["init", "-b", "main", repository]);
    const target = join(worktreeRoot, "run-1");

    const prepared = await prepareBaseBundle({ repositoryDirectory: repository, remote, repository: "owner/repo", target, baseBranch: "develop" });

    expect(prepared).toEqual({ directory: target, baseSha: developSha });
  });

  it("prepares a follow-up from the pull request branch only while it is at the pinned head", async () => {
    const remote = await mkdtemp(join(tmpdir(), "aidd-controller-remote-"));
    const repository = await mkdtemp(join(tmpdir(), "aidd-controller-source-"));
    const worktreeRoot = await mkdtemp(join(tmpdir(), "aidd-controller-worktrees-"));
    temporaryDirectories.push(remote, repository, worktreeRoot);
    await run("git", ["init", "-b", "main", remote]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "base"]);
    await run("git", ["-C", remote, "switch", "-c", "aidd/owner-repo-issue-7-run-1"]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "pr"]);
    const head = (await execText("git", ["-C", remote, "rev-parse", "HEAD"])).trim();
    await run("git", ["-C", remote, "switch", "main"]);
    await run("git", ["init", "-b", "main", repository]);
    const target = join(worktreeRoot, "run-2");

    await expect(prepareBaseBundle({
      repositoryDirectory: repository, remote, repository: "owner/repo", target, baseBranch: "aidd/owner-repo-issue-7-run-1", expectedSha: head,
    })).resolves.toEqual({ directory: target, baseSha: head });

    const moved = prepareBaseBundle({
      repositoryDirectory: repository, remote, repository: "owner/repo", target, baseBranch: "aidd/owner-repo-issue-7-run-1", expectedSha: "e".repeat(40),
    });
    await expect(moved).rejects.toBeInstanceOf(PullRequestHeadMovedError);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("prepares a fixed base bundle of the default branch without writing into the source tree", async () => {
    const remote = await mkdtemp(join(tmpdir(), "aidd-controller-remote-"));
    const repository = await mkdtemp(join(tmpdir(), "aidd-controller-source-"));
    const worktreeRoot = await mkdtemp(join(tmpdir(), "aidd-controller-worktrees-"));
    temporaryDirectories.push(remote, repository, worktreeRoot);
    await run("git", ["init", "-b", "main", remote]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "base"]);
    const baseSha = (await execText("git", ["-C", remote, "rev-parse", "HEAD"])).trim();
    await run("git", ["init", "-b", "main", repository]);
    const sourceBefore = await execText("git", ["-C", repository, "status", "--porcelain", "--ignored"]);
    const target = join(worktreeRoot, "run-1");

    const prepared = await prepareBaseBundle({ repositoryDirectory: repository, remote, repository: "owner/repo", target });

    expect(prepared).toEqual({ directory: target, baseSha });
    const record = JSON.parse(await readFile(join(target, "base.json"), "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ schema_version: 1, repository: "owner/repo", base_sha: baseSha });
    await expect(readPreparedBase(target, "owner/repo")).resolves.toMatchObject({ base_sha: baseSha });
    expect((await stat(join(target, "input", "base.bundle"))).mode & 0o777).toBe(0o400);
    expect(await execText("git", ["-C", repository, "status", "--porcelain", "--ignored"])).toBe(sourceBefore);
    await expect(stat(join(target, "base.git"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  if (!condition()) throw new Error("condition not reached");
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile(command, arguments_, (error) => error === null ? resolve() : reject(error)));
}

function execText(command: string, arguments_: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(command, arguments_, (error, stdout) => error === null ? resolve(stdout) : reject(error)));
}

class RecordingIssueSource implements IssueSource {
  readonly mutations: string[] = [];
  private readonly task: TaskRef = { provider: "github", repository: "owner/repo", issue_number: 1 };
  async listQueued(): Promise<TaskRef[]> { return [this.task]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "T", body: "B", comments: [] }; }
  async markRunning(): Promise<void> { this.mutations.push("running"); }
  async markQueued(): Promise<void> { this.mutations.push("queued"); }
  async markNeedsInfo(): Promise<void> { this.mutations.push("needs-info"); }
  async markBlocked(): Promise<void> { this.mutations.push("blocked"); }
  async publishPullRequest(_task: TaskRef, _input: PullRequestInput): Promise<string> { this.mutations.push("pr"); return "https://example.test/pr/1"; }
  async markDone(): Promise<void> { this.mutations.push("done"); }
  async markSplitProposed(): Promise<void> { this.mutations.push("split-proposed"); }
}

function modelDataPolicy() {
  return { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };
}

function controllerConfigAt(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    repositoryModelDataPolicies: { "owner/repo": modelDataPolicy() },
    dataDirectory,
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
