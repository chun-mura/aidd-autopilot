import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Controller, FileRunArtifacts, FileRunStore } from "../../packages/core/src/index.js";
import { ensureControllerDataDirectory, prepareBaseBundle, runCli } from "../../apps/controller/src/main.js";
import type { ControllerConfig } from "../../apps/controller/src/config.js";
import { readEmergencyStop } from "../../apps/controller/src/emergency-stop.js";
import {
  StagedDockerRunner,
  teardownRun,
} from "../../packages/platform-docker/src/index.js";
import { DOCKER_ENABLED, RUNTIME, testRunId, ZERO, countLabeled, dockerOk, repositoryRoot } from "./support/harness.js";
import {
  buildFixtureImage,
  createDrillRepository,
  DRILL_POLICY,
  DrillIssueSource,
  drillOptions,
  DRILL_IMAGE_PREFIX,
  git,
  REPOSITORY,
  removeDirectory,
  scratchDirectory,
  stageContainers,
  expectOwnerOnlyTree,
  type DrillRepository,
} from "./support/ops.js";

// Emergency stop on real Docker. A run is stopped while its agent stage is still running. Afterwards
// no labeled resource remains, the run is blocked with the reason, nothing is published, dispatch is
// refused until cleanup is complete, and resume succeeds only after that. The agent is a stub that
// never finishes (tests/docker/fixtures/slow-claude). Fake credentials only.

const SLOW_IMAGE = `${DRILL_IMAGE_PREFIX}slow`;
const REASON = "suspected credential exposure (drill)";

describe.skipIf(!DOCKER_ENABLED)("emergency stop on real Docker (ops drill)", () => {
  const runId = testRunId("stop");
  let repository: DrillRepository;
  let dataDirectory = "";
  let artifactRoot = "";
  let stateDirectory = "";

  beforeAll(async () => {
    await buildFixtureImage(SLOW_IMAGE, join(repositoryRoot, "tests/docker/fixtures/slow-claude"));
    repository = await createDrillRepository();
    dataDirectory = await scratchDirectory("aidd-ops-stop-data-");
    artifactRoot = join(dataDirectory, "artifacts");
    stateDirectory = join(dataDirectory, "production", "runs");
    await ensureControllerDataDirectory(dataDirectory);
    await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  }, 900_000);

  afterAll(async () => {
    await teardownRun(runId, { runtime: RUNTIME }).catch(() => undefined);
    await dockerOk(["rmi", "-f", SLOW_IMAGE]).catch(() => undefined);
    if (repository !== undefined) await removeDirectory(repository.root);
    if (dataDirectory.length > 0) await removeDirectory(dataDirectory);
  }, 300_000);

  it("stops an in-flight run, leaves nothing labeled, publishes nothing, and resumes only after cleanup", async () => {
    const branch = `aidd/owner-repo-1-${runId}`;
    const prepared = await prepareBaseBundle({
      repositoryDirectory: repository.source,
      remote: repository.remote,
      repository: REPOSITORY,
      target: join(dataDirectory, "prepared", runId),
    });
    const runner = new StagedDockerRunner(drillOptions({ image: SLOW_IMAGE, artifactRoot, remote: repository.remote }));
    const issue = new DrillIssueSource({ provider: "github", repository: REPOSITORY, issue_number: 1 });
    const controller = new Controller({
      issue,
      runner,
      store: new FileRunStore(stateDirectory),
      artifacts: new FileRunArtifacts(artifactRoot),
      workflow: { id: "aidd", version: "1" },
      runnerImageDigest: "sha256:drill",
      adapterVersions: { issue: "drill", runner: "drill" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: (_task, id) => ({
        branch,
        artifact_dir: join(artifactRoot, id),
        working_dir: prepared.directory,
      }),
      modelDataPolicy: () => DRILL_POLICY,
      createRunId: () => runId,
    });
    const config = drillConfig(dataDirectory, repository);
    const compose = () => ({
      controller,
      pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
      stateDirectory,
    });
    const silent = { write: (_chunk: string) => true } as unknown as NodeJS.WritableStream;

    // Start the run and wait until its agent stage is running.
    const ticking = controller.tick().catch((error: unknown) => error);
    await vi.waitFor(async () => {
      expect(await stageContainers(runId, "agent")).toHaveLength(1);
    }, { timeout: 300_000, interval: 1_000 });
    expect(await countLabeled(runId)).not.toEqual(ZERO);
    // Stop mid-agent through the real CLI path.
    const stopErrors: string[] = [];
    const stopStderr = { write: (chunk: string) => { stopErrors.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream;
    const stopped = await runCli(["stop", "--reason", REASON], { load: async () => config, compose, stdout: silent, stderr: stopStderr });
    expect(stopped, stopErrors.join("")).toBe(0);
    await ticking;

    expect(await stageContainers(runId, "agent")).toEqual([]);
    expect(await countLabeled(runId)).toEqual(ZERO);
    expect(issue.blocked).toEqual([expect.objectContaining({ message: `Emergency stop: ${REASON}`, idempotencyKey: runId })]);
    expect(issue.pullRequests).toEqual([]);
    expect(issue.calls).not.toContain("publishPullRequest");
    expect(await readEmergencyStop(dataDirectory)).toMatchObject({ reason: REASON });
    expect((await new FileRunStore(stateDirectory).load(runId))).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
    expect(git(repository.remote, ["for-each-ref", "--format=%(refname)"])).not.toContain(`refs/heads/${branch}`);

    // Dispatch stays refused while stopped, and the refusal names the reason.
    const callsBeforeTick = issue.calls.length;
    const stderr: string[] = [];
    const capture = { write: (chunk: string) => { stderr.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream;
    expect(await runCli(["tick"], { load: async () => config, compose, stdout: silent, stderr: capture })).toBe(1);
    expect(stderr.join("")).toContain("emergency stop is active");
    expect(issue.calls.length).toBe(callsBeforeTick);
    expect(await countLabeled(runId)).toEqual(ZERO);

    // Resume is refused while a labeled resource exists, and succeeds once none remains.
    expect(await runCli(["resume"], {
      load: async () => config,
      compose,
      stdout: silent,
      stderr: silent,
      countLabeledResources: async () => 1,
    })).toBe(1);
    expect(await readEmergencyStop(dataDirectory)).toBeDefined();

    const resumeErrors: string[] = [];
    const resumeStderr = { write: (chunk: string) => { resumeErrors.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream;
    expect(await runCli(["resume"], {
      load: async () => config,
      compose,
      stdout: silent,
      stderr: resumeStderr,
      // Scoped to this drill's run. Other drill files share the daemon, so a global count can be non-zero here.
      countLabeledResources: async () => {
        const left = await countLabeled(runId);
        return left.containers + left.volumes + left.networks;
      },
    }), resumeErrors.join("")).toBe(0);
    expect(await readEmergencyStop(dataDirectory)).toBeUndefined();
    expect(await countLabeled(runId)).toEqual(ZERO);

    // Audit the real run's data directory: owner-only modes, and no fake secret written to disk.
    expect(await expectOwnerOnlyTree(dataDirectory, ["controller-token", "runner-token", "model-token"])).toBeGreaterThan(3);
  }, 900_000);
});

function drillConfig(dataDirectory: string, repository: DrillRepository): ControllerConfig {
  return {
    repositories: [REPOSITORY],
    controllerGithubToken: "controller-token",
    runnerGithubToken: "runner-token",
    runnerGithubTokenExpiresAt: "2099-01-01T00:00:00Z",
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: SLOW_IMAGE,
    repositoryWorkspaces: { [REPOSITORY]: repository.source },
    repositoryModelDataPolicies: { [REPOSITORY]: DRILL_POLICY },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: "aidd-autopilot-proxy:latest",
    containerRuntime: RUNTIME,
    containerCpus: 1,
    containerMemory: "1g",
    containerPidsLimit: 256,
    workspaceSize: "256m",
    tmpSize: "64m",
    outputSize: "768m",
    maxArtifactBytes: 16 * 1024 * 1024,
    maxBundleBytes: 512 * 1024 * 1024,
    maxArtifactFiles: 100,
    ingestTimeoutSeconds: 60,
    limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
  } as ControllerConfig;
}
