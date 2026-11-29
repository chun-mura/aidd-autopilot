import { lstat, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { FileRunArtifacts, FileRunStore, type RunRecord } from "../../../packages/core/src/index.js";
import type { ControllerConfig } from "../src/config.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { testGitHubApp, testGitHubAppKeyPem } from "../../../fixtures/github-app.js";
import { clearEmergencyStop, writeEmergencyStop } from "../src/emergency-stop.js";
import { ensureControllerDataDirectory, runCli, withTickLock } from "../src/main.js";

// Audit view of what the controller writes. Every file and directory under the data directory must be
// owner-only, and no configured secret may appear in any of them. The secrets are fake and unique to
// this test, so a match can only come from the controller writing a value it was given.

const temporaryDirectories: string[] = [];
const SECRETS = {
  model: "FAKE-MODEL-OAUTH-2222222222",
  // A line of the App private key's base64 body: any copy of the key would contain it.
  githubAppKey: testGitHubAppKeyPem().split("\n")[1]!,
};
const RUN_ID = "audit-run-1";
const OLD = "2026-01-01T00:00:00.000Z";

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function walk(directory: string): Promise<string[]> {
  const entries: string[] = [];
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    entries.push(path);
    if ((await lstat(path)).isDirectory()) entries.push(...await walk(path));
  }
  return entries;
}

async function expectNoSecretInFiles(entries: string[]): Promise<void> {
  for (const entry of entries) {
    if ((await stat(entry)).isDirectory()) continue;
    const text = await readFile(entry, "utf8");
    for (const secret of Object.values(SECRETS)) expect(text, entry).not.toContain(secret);
  }
}

function config(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: SECRETS.model,
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    repositoryModelDataPolicies: { "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" } },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: `sha256:${"b".repeat(64)}`,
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

function captured(): { stream: Writable; text: () => string } {
  let contents = "";
  return { stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }), text: () => contents };
}

describe("controller data directory audit", () => {
  it("writes only owner-only files and directories, and no configured secret", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-audit-")));
    temporaryDirectories.push(directory);
    const settings = config(directory);
    await ensureControllerDataDirectory(directory);
    const artifactRoot = join(directory, "production", "artifacts");
    const artifacts = new FileRunArtifacts(artifactRoot);
    const store = new FileRunStore(join(directory, "production", "runs"));
    const artifactDirectory = join(artifactRoot, RUN_ID);
    const workspace = join(directory, "production", "workspaces", RUN_ID);
    await artifacts.writeRequest({
      run_id: RUN_ID,
      issue_context: { repository: "owner/repo", issue_number: 1, title: "t", body: "b", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: settings.limits,
      workspace: { branch: "aidd/audit", artifact_dir: artifactDirectory, working_dir: workspace },
    } as never);
    const record: RunRecord = {
      run_id: RUN_ID,
      state: "running",
      state_changed_at: OLD,
      attempt: 1,
      workflow: { id: "aidd", version: "1" },
      runner_image_digest: settings.runnerImage,
      proxy_image_digest: settings.proxyImage.slice(settings.proxyImage.lastIndexOf("@") + 1),
      adapter_versions: {},
      runner_cleanup_completed: false,
    };
    await store.save(record);
    await store.save({ ...record, state: "blocked", runner_cleanup_completed: true });
    await writeEmergencyStop(directory, "audit drill", new Date("2026-11-28T00:00:00Z"));
    await clearEmergencyStop(directory);
    await writeEmergencyStop(directory, "audit drill", new Date("2026-11-28T00:00:00Z"));
    await withTickLock(directory, async () => undefined);

    const entries = await walk(directory);
    expect(entries.length).toBeGreaterThan(5);
    for (const entry of entries) {
      const mode = (await lstat(entry)).mode & 0o777;
      const isDirectory = (await stat(entry)).isDirectory();
      expect({ entry, mode }).toEqual({ entry, mode: isDirectory ? 0o700 : 0o600 });
    }
    await expectNoSecretInFiles(entries);
  });

  it("keeps the same guarantees across the operator commands", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-audit-cli-")));
    temporaryDirectories.push(directory);
    const settings = config(directory);
    const stdout = captured();
    const stderr = captured();
    const compose = () => ({ controller: { stopRun: async () => undefined, tick: async () => undefined, reconcile: async () => undefined, retry: async () => undefined } as never, repositoryConfigs: fixedRepositoryConfigs(["owner/repo"]), pullRequestPolicy: { assertPullRequestRequired: async () => undefined }, stateDirectory: join(directory, "production", "runs") });
    const cli = (arguments_: string[]) => runCli(arguments_, { load: async () => settings, compose, stdout: stdout.stream, stderr: stderr.stream, now: () => new Date("2026-11-28T00:00:00Z"), countLabeledResources: async () => 0 });

    expect(await cli(["stop", "--reason", "audit drill"])).toBe(0);
    expect(await cli(["resume"])).toBe(0);
    expect(await cli(["prune", "--older-than", "30"])).toBe(0);

    const entries = await walk(directory);
    for (const entry of entries) {
      const mode = (await lstat(entry)).mode & 0o777;
      const isDirectory = (await stat(entry)).isDirectory();
      expect({ entry, mode }).toEqual({ entry, mode: isDirectory ? 0o700 : 0o600 });
    }
    await expectNoSecretInFiles(entries);
    for (const secret of Object.values(SECRETS)) {
      expect(stdout.text() + stderr.text()).not.toContain(secret);
    }
  });
});
