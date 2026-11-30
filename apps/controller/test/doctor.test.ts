import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { PullRequestPolicySource, RepositoryConfigLoader, RepositoryConfigResolution } from "@aidd-autopilot/core";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { testGitHubApp, testGitHubAppKeyPem } from "../../../fixtures/github-app.js";
import type { HostResources } from "@aidd-autopilot/platform-docker";
import type { ControllerConfig } from "../src/config.js";
import { diagnose, renderDoctor, type DoctorEnvironment } from "../src/doctor.js";
import { writeEmergencyStop } from "../src/emergency-stop.js";
import { runCli, type CliDependencies } from "../src/main.js";

const temporaryDirectories: string[] = [];
const MODEL_TOKEN = "sk-ant-oat01-doctor-test-token-value";

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface Scenario {
  config: ControllerConfig;
  verifyImages: (config: ControllerConfig) => Promise<void>;
  hostResources: (config: ControllerConfig) => Promise<HostResources>;
  repositoryConfigs: RepositoryConfigLoader;
  pullRequestPolicy: PullRequestPolicySource;
}

interface Case {
  name: string;
  /** The doctor item expected to be NG, or undefined when every gate passes. */
  refusal: string | undefined;
  arrange: (scenario: Scenario, directory: string) => Promise<void> | void;
}

const CASES: Case[] = [
  { name: "every gate passes", refusal: undefined, arrange: () => undefined },
  {
    name: "an invalid .aidd/autopilot.json (blocks only that repository's Issues)",
    refusal: undefined,
    arrange: (scenario) => {
      scenario.repositoryConfigs = { load: async () => new Map<string, RepositoryConfigResolution>([["owner/repo", { ok: false, errors: ["bad base_branch"], blob_sha: "b1" }]]) };
    },
  },
  {
    name: "an emergency stop",
    refusal: "emergency_stop",
    arrange: async ({ config }) => { await writeEmergencyStop(config.dataDirectory, "drill", new Date("2026-11-30T00:00:00Z")); },
  },
  { name: "open egress", refusal: "egress", arrange: (scenario) => { scenario.config = { ...scenario.config, egress: "open" }; } },
  { name: "an unpinned image", refusal: "image_digests", arrange: (scenario) => { scenario.config = { ...scenario.config, runnerImage: "aidd-runner:latest" }; } },
  { name: "an undersized output_size", refusal: "output_size", arrange: (scenario) => { scenario.config = { ...scenario.config, outputSize: "256m" }; } },
  {
    name: "no model data policy",
    refusal: "model_data_policy:owner/repo",
    arrange: (scenario) => { scenario.config = { ...scenario.config, repositoryModelDataPolicies: {} }; },
  },
  {
    name: "a group-readable App key",
    refusal: "github_app_key",
    arrange: async (scenario, directory) => {
      const keyPath = join(directory, "loose-key");
      await writeFile(keyPath, testGitHubAppKeyPem(), { mode: 0o644 });
      await chmod(keyPath, 0o644);
      scenario.config = { ...scenario.config, githubApp: { ...scenario.config.githubApp, privateKeyPath: keyPath } };
    },
  },
  {
    name: "a missing container runtime",
    refusal: "container_runtime",
    arrange: (scenario, directory) => { scenario.config = { ...scenario.config, containerRuntime: join(directory, "removed-docker") }; },
  },
  {
    name: "a local image that does not match its pin",
    refusal: "image_pins",
    arrange: (scenario) => { scenario.verifyImages = async () => { throw new Error("runner image digest mismatch"); }; },
  },
  {
    name: "more concurrent runs than Docker has room for",
    refusal: "host_capacity",
    arrange: (scenario) => {
      scenario.config = { ...scenario.config, maxConcurrentRuns: 4 };
      scenario.hostResources = async () => ({ cpus: 4, memoryBytes: 4 * 1024 ** 3 });
    },
  },
  {
    name: "a workspace whose origin is another repository",
    refusal: "workspace:owner/repo",
    arrange: async ({ config }) => {
      await run("git", ["-C", config.repositoryWorkspaces["owner/repo"]!, "remote", "set-url", "origin", "git@github.com:owner/other.git"]);
    },
  },
  {
    name: "a repository config that cannot be loaded",
    refusal: "repository_config",
    arrange: (scenario) => { scenario.repositoryConfigs = { load: async () => { throw new Error("GitHub returned HTTP 401"); } }; },
  },
  {
    name: "a repository with no loaded configuration",
    refusal: "repository_config",
    arrange: (scenario) => { scenario.repositoryConfigs = { load: async () => new Map() }; },
  },
  {
    name: "a base branch without a pull-request rule",
    refusal: "pull_request_required:owner/repo@main",
    arrange: (scenario) => {
      scenario.pullRequestPolicy = { assertPullRequestRequired: async () => { throw new Error("Production dispatch refused: no active pull request rule for owner/repo:main"); } };
    },
  },
  {
    name: "an unprotected branch pinned by a retry_wait run",
    refusal: "pull_request_required:owner/repo@release",
    arrange: async (scenario, directory) => {
      const runs = join(directory, "production", "runs");
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, "retry.json"), JSON.stringify({
        run_id: "run-retry",
        state: "retry_wait",
        state_changed_at: "2026-11-30T00:00:00.000Z",
        runner_cleanup_completed: true,
        request: { task: { repository: "owner/repo" }, workspace: { base_branch: "release" } },
      }));
      scenario.pullRequestPolicy = {
        assertPullRequestRequired: async (_repository, branch) => {
          if (branch === "release") throw new Error("Production dispatch refused: no active pull request rule for owner/repo:release");
        },
      };
    },
  },
];

describe("doctor and tick share the dispatch gates", () => {
  it.each(CASES)("agree for $name", async ({ refusal, arrange }) => {
    const { scenario, directory } = await newScenario();
    await arrange(scenario, directory);

    const doctor = await runDoctor(scenario);
    const tick = await runTick(scenario);

    const ng = doctor.items.filter((item) => item.startsWith("NG"));
    // The same inputs give the same verdict: doctor OK if and only if tick passes every gate and dispatches.
    expect(doctor.exitCode === 0).toBe(tick.calls.includes("tick"));
    if (refusal === undefined) {
      expect(ng).toEqual([]);
      expect(doctor.exitCode).toBe(0);
      expect(tick.exitCode).toBe(0);
    } else {
      expect(ng.map((line) => line.split(/\s+/)[1])).toEqual([refusal]);
      expect(doctor.exitCode).toBe(1);
      expect(tick.exitCode).toBe(1);
      // The message doctor shows is the one tick refuses with.
      expect(tick.stderr.trim().length).toBeGreaterThan(0);
      expect(ng[0]).toContain(tick.stderr.trim().split("\n")[0]!.slice(0, 40));
      expect(doctor.text).toMatch(new RegExp(`NG\\s+${escape(refusal)}[^\\n]*\\n\\s+fix: \\S`));
    }
  });

  it("reports an invalid repository config as WARN with its fix, without failing", async () => {
    const { scenario } = await newScenario();
    scenario.repositoryConfigs = { load: async () => new Map<string, RepositoryConfigResolution>([["owner/repo", { ok: false, errors: ["bad base_branch"], blob_sha: "b1" }]]) };

    const doctor = await runDoctor(scenario);

    expect(doctor.exitCode).toBe(0);
    expect(doctor.text).toMatch(/WARN repository_config:owner\/repo\s+\.aidd\/autopilot\.json is invalid[^\n]*bad base_branch\n\s+fix: fix \.aidd\/autopilot\.json/);
  });

  it("skips the GitHub calls when --offline is given", async () => {
    const { scenario } = await newScenario();
    const calls: string[] = [];
    scenario.repositoryConfigs = { load: async () => { calls.push("load"); return new Map(); } };
    scenario.pullRequestPolicy = { assertPullRequestRequired: async () => { calls.push("protect"); } };

    const doctor = await runDoctor(scenario, { offline: true, mintToken: async () => { calls.push("mint"); return "minted"; } });

    expect(calls).toEqual([]);
    expect(doctor.exitCode).toBe(0);
    expect(doctor.text).toMatch(/SKIP repository_config\s+offline/);
    expect(doctor.text).toMatch(/SKIP pull_request_required\s+offline/);
    expect(doctor.text).toMatch(/SKIP github_app_token:owner\s+offline/);
  });

  it("reports a token that cannot be minted, and skips it when the key is unusable", async () => {
    const { scenario, directory } = await newScenario();
    const failing = await runDoctor(scenario, { mintToken: async () => { throw new Error("GitHub App installation token request failed with HTTP 404"); } });
    expect(failing.exitCode).toBe(1);
    expect(failing.text).toMatch(/NG\s+github_app_token:owner\s+[^\n]*HTTP 404\n\s+fix: check github_app\.app_id and github_app\.installations\["owner"\]/);
    expect(failing.text).toContain("including Actions: Read; after adding a permission to the App, approve it on the owner installation");

    const keyPath = join(directory, "missing-key");
    scenario.config = { ...scenario.config, githubApp: { ...scenario.config.githubApp, privateKeyPath: keyPath } };
    const skipped = await runDoctor(scenario, { mintToken: async () => { throw new Error("must not be called"); } });
    expect(skipped.text).toMatch(/SKIP github_app_token:owner\s+the GitHub App key is not usable/);
  });

  it("refuses a data directory under a symbolic link, as every controller command does", async () => {
    const { scenario, directory } = await newScenario();
    const link = join(directory, "data-link");
    await mkdir(join(directory, "real-data"), { mode: 0o700 });
    await symlink(join(directory, "real-data"), link);
    scenario.config = { ...scenario.config, dataDirectory: link };

    const doctor = await runDoctor(scenario);
    const tick = await runTick(scenario);

    expect(doctor.exitCode).toBe(1);
    expect(doctor.text).toMatch(/NG\s+data_directory\s+Controller data directory must not be a symbolic link\n\s+fix: /);
    expect(tick.calls).toEqual([]);
    expect(tick.exitCode).toBe(1);
  });

  it("reports a config that does not load and skips what depends on it", async () => {
    const stdout = captureStream();
    const exitCode = await runCli(["doctor", "--offline"], {
      load: async () => { throw new Error("runner_image must be a non-empty string"); },
      doctor: healthyHost(),
      stdout: stdout.stream,
      stderr: captureStream().stream,
    });

    expect(exitCode).toBe(1);
    expect(stdout.text()).toMatch(/NG\s+config\s+runner_image must be a non-empty string\n\s+fix: run AP_CONTROLLER_CONFIG=<config path> scripts\/build-image\.sh/);
    expect(stdout.text()).toMatch(/SKIP data_directory\s+the config did not load/);
    expect(stdout.text()).toMatch(/SKIP dispatch_gates\s+the config did not load/);
  });

  it("never prints the model token or the App key", async () => {
    const { scenario } = await newScenario();
    // A message that carries the token must still come out redacted.
    scenario.verifyImages = async () => { throw new Error(`docker said ${MODEL_TOKEN}`); };

    const doctor = await runDoctor(scenario);

    expect(doctor.text).toContain("[redacted]");
    expect(doctor.text + doctor.stderr).not.toContain(MODEL_TOKEN);
    expect(doctor.text + doctor.stderr).not.toContain("PRIVATE KEY");
  });

  it("rejects unknown arguments", async () => {
    const stderr = captureStream();
    expect(await runCli(["doctor", "--token", "x"], { stdout: captureStream().stream, stderr: stderr.stream })).toBe(2);
    expect(stderr.text()).toContain("doctor [--offline]");
  });
});

describe("doctor host checks", () => {
  function environment(overrides: Partial<DoctorEnvironment> = {}): DoctorEnvironment {
    return {
      offline: true,
      platform: "darwin",
      homeDirectory: "/operator-home",
      xdgConfigHome: undefined,
      nodeVersion: "v22.11.0",
      probe: async (command) => `${command} 1.0\n`,
      readText: async () => undefined,
      loadConfig: async () => { throw new Error("Controller config must be valid JSON"); },
      ensureDataDirectory: async () => undefined,
      dispatchGates: async () => [],
      mintToken: async () => "minted",
      ...overrides,
    };
  }

  it("names each missing prerequisite with its fix and treats gh as optional", async () => {
    const items = await diagnose(environment({
      nodeVersion: "v20.10.0",
      probe: async (command) => { if (command === "git" || command === "docker" || command === "gh") throw new Error("ENOENT"); return "ok"; },
    }));
    const text = renderDoctor(items);

    expect(text).toMatch(/NG\s+node\s+v20\.10\.0\n\s+fix: install Node\.js 22 or later/);
    expect(text).toMatch(/NG\s+git\s+not found or not working\n\s+fix: install git/);
    expect(text).toMatch(/NG\s+docker\s+not found or not working\n\s+fix: install Docker Desktop or OrbStack/);
    expect(text).toMatch(/SKIP gh\s+not found \(optional\)\n\s+fix: optional/);
    expect(text).toMatch(/NG\s+config\s+Controller config must be valid JSON\n\s+fix: create the config with bin\/aidd-autopilot init/);
  });

  it("checks that the launchd agent or systemd units are installed and keep run workers alive", async () => {
    const files = (contents: Record<string, string>) => async (path: string) => contents[path];
    const plist = "/operator-home/Library/LaunchAgents/com.aidd-autopilot.watcher.plist";
    const timer = "/xdg/systemd/user/aidd-autopilot-watcher.timer";
    const service = "/xdg/systemd/user/aidd-autopilot-watcher.service";
    const render = async (overrides: Partial<DoctorEnvironment>) => renderDoctor(await diagnose(environment(overrides)));

    expect(await render({ readText: files({}) })).toMatch(new RegExp(`WARN service\\s+not installed: ${escape(plist)}\\n\\s+fix: run scripts/install-launchd\\.sh`));
    expect(await render({ readText: files({ [plist]: "<plist><key>KeepAlive</key><false/></plist>" }) })).toMatch(/WARN service\s+outdated \(no AbandonProcessGroup[^\n]*\n\s+fix: [^\n]*run it again after an update/);
    expect(await render({ readText: files({ [plist]: "<key>AbandonProcessGroup</key>\n  <true/>" }) })).toMatch(/OK\s+service\s+\/operator-home/);

    const linux = (contents: Record<string, string>) => render({ platform: "linux", xdgConfigHome: "/xdg", readText: files(contents) });
    expect(await linux({ [timer]: "[Timer]" })).toMatch(/WARN service\s+not installed: /);
    expect(await linux({ [timer]: "[Timer]", [service]: "[Service]\nType=oneshot\n" })).toMatch(/WARN service\s+outdated \(no KillMode=process/);
    expect(await linux({ [timer]: "[Timer]", [service]: "[Service]\nKillMode=process\n" })).toMatch(/OK\s+service\s+\/xdg\/systemd\/user\/aidd-autopilot-watcher\.service/);

    expect(await render({ platform: "win32" })).toMatch(/SKIP service\s+no watcher installer for win32/);
  });

  it("shows max_concurrent_runs on the config line", async () => {
    const text = renderDoctor(await diagnose(environment({ loadConfig: async () => ({ ...controllerConfigAt("/data"), maxConcurrentRuns: 3 }) , dispatchGates: async () => [] })));
    expect(text).toMatch(/OK\s+config\s+max_concurrent_runs=3/);
  });
});

async function newScenario(): Promise<{ scenario: Scenario; directory: string }> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-doctor-")));
  temporaryDirectories.push(directory);
  const config = controllerConfigAt(directory);
  const workspace = config.repositoryWorkspaces["owner/repo"]!;
  await mkdir(workspace, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", workspace]);
  await run("git", ["-C", workspace, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
  return {
    directory,
    scenario: {
      config,
      verifyImages: async () => undefined,
      hostResources: async () => ({ cpus: 64, memoryBytes: 256 * 1024 ** 3 }),
      repositoryConfigs: fixedRepositoryConfigs(config.repositories),
      pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
    },
  };
}

function compose(scenario: Scenario, calls: string[]): NonNullable<CliDependencies["compose"]> {
  return (_config, shadowMode) => ({
    controller: {
      advance: async (runId: string) => { calls.push(`advance:${runId}`); },
      // "tick" marks that every gate passed and the tick reached dispatch.
      dispatch: async () => { calls.push("tick"); return []; },
    } as never,
    repositoryConfigs: scenario.repositoryConfigs,
    pullRequestPolicy: scenario.pullRequestPolicy,
    stateDirectory: join(scenario.config.dataDirectory, shadowMode ? "shadow" : "production", "runs"),
  });
}

function healthyHost(): NonNullable<CliDependencies["doctor"]> {
  return {
    platform: "darwin",
    homeDirectory: "/operator-home",
    nodeVersion: "v22.11.0",
    probe: async (command) => `${command} 1.0\n`,
    readText: async () => "<key>AbandonProcessGroup</key><true/>",
    mintToken: async () => "an installation token was minted and revoked",
  };
}

async function runDoctor(scenario: Scenario, options: { offline?: boolean; mintToken?: () => Promise<string> } = {}) {
  const stdout = captureStream();
  const stderr = captureStream();
  const exitCode = await runCli(options.offline === true ? ["doctor", "--offline"] : ["doctor"], {
    load: async () => scenario.config,
    verifyImages: scenario.verifyImages,
    hostResources: scenario.hostResources,
    compose: compose(scenario, []),
    doctor: { ...healthyHost(), ...(options.mintToken === undefined ? {} : { mintToken: options.mintToken }) },
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return { exitCode, text: stdout.text(), stderr: stderr.text(), items: stdout.text().split("\n").filter((line) => /^(OK|NG|SKIP|WARN)\s/.test(line)) };
}

async function runTick(scenario: Scenario) {
  const calls: string[] = [];
  const stderr = captureStream();
  const exitCode = await runCli(["tick"], {
    workers: async (runId: string) => { calls.push(`worker:${runId}`); },
    load: async () => scenario.config,
    verifyImages: scenario.verifyImages,
    hostResources: scenario.hostResources,
    compose: compose(scenario, calls),
    stdout: captureStream().stream,
    stderr: stderr.stream,
  });
  return { exitCode, calls, stderr: stderr.text() };
}

function controllerConfigAt(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: MODEL_TOKEN,
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    repositoryModelDataPolicies: { "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" } },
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
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    maxConcurrentRuns: 1,
  };
}

function captureStream(): { stream: Writable; text: () => string } {
  let contents = "";
  return {
    stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }),
    text: () => contents,
  };
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile(command, arguments_, (error) => error === null ? resolve() : reject(error)));
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
