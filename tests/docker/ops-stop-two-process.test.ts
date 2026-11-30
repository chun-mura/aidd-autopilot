import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Controller, FileRunArtifacts, FileRunStore } from "../../packages/core/src/index.js";
import { ensureControllerDataDirectory, prepareBaseBundle, runCli } from "../../apps/controller/src/main.js";
import { activeEmergencyStopMessage } from "../../apps/controller/src/emergency-stop.js";
import { fixedRepositoryConfigs } from "../../fixtures/repository-configs.js";
import {
  EmergencyStopError,
  StagedDockerRunner,
  teardownRun,
} from "../../packages/platform-docker/src/index.js";
import { DOCKER_ENABLED, PROXY_IMAGE, RUNTIME, testRunId, ZERO, countLabeled, dockerOk, repositoryRoot } from "./support/harness.js";
import {
  buildFixtureImage,
  createDrillRepository,
  DRILL_IMAGE_PREFIX,
  DRILL_POLICY,
  DRILL_SPLIT_MESSAGES,
  DrillIssueSource,
  drillConfig,
  drillOptions,
  git,
  imageIdOf,
  REPOSITORY,
  removeDirectory,
  requestFor,
  scratchDirectory,
  stageContainers,
  type DrillRepository,
} from "./support/ops.js";

// Emergency stop across two processes, on real Docker. The child is a production tick (runCli takes the
// tick lock and runs the dispatch gates) on slow-claude. The parent stops the run while the child holds
// the lock. Nothing is pushed, no pull request is opened, and the run ends blocked with the stop's reason.
// A second case shows that a stop in force before the publish stage starts publishes nothing.

const SLOW_IMAGE = `${DRILL_IMAGE_PREFIX}slow-two`;
const FAKE_IMAGE = `${DRILL_IMAGE_PREFIX}fake-two`;
const REASON = "suspected credential exposure (two-process drill)";

describe.skipIf(!DOCKER_ENABLED)("emergency stop from a second process (ops drill)", () => {
  let repository: DrillRepository;
  let dataDirectory = "";
  let artifactRoot = "";
  let stateDirectory = "";

  beforeAll(async () => {
    await buildFixtureImage(SLOW_IMAGE, join(repositoryRoot, "tests/docker/fixtures/slow-claude"));
    await buildFixtureImage(FAKE_IMAGE, join(repositoryRoot, "tests/docker/fixtures/fake-claude"));
    repository = await createDrillRepository();
    // The child's gates read origin as the configured repository. Fetches go to `upstream`, the local bare remote.
    git(repository.source, ["remote", "add", "upstream", repository.remote]);
    git(repository.source, ["remote", "add", "origin", `https://github.com/${REPOSITORY}.git`]);
    dataDirectory = await scratchDirectory("aidd-ops-two-data-");
    artifactRoot = join(dataDirectory, "artifacts");
    stateDirectory = join(dataDirectory, "production", "runs");
    await ensureControllerDataDirectory(dataDirectory);
    await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  }, 900_000);

  afterAll(async () => {
    await dockerOk(["rmi", "-f", SLOW_IMAGE]).catch(() => undefined);
    await dockerOk(["rmi", "-f", FAKE_IMAGE]).catch(() => undefined);
    if (repository !== undefined) await removeDirectory(repository.root);
    if (dataDirectory.length > 0) await removeDirectory(dataDirectory);
  }, 300_000);

  it("stops a run that another process's tick holds: nothing is pushed, no pull request opens, the run is blocked with the reason", async () => {
    const runId = testRunId("stop-two");
    const branch = `aidd/owner-repo-1-${runId}`;
    const reportPath = join(dataDirectory, `${runId}-report.json`);
    const runnerImage = await imageIdOf(SLOW_IMAGE);
    const proxyImage = await imageIdOf(PROXY_IMAGE);
    const childConfig = { dataDirectory, artifactRoot, repository, runnerImage, proxyImage, runId, branch, reportPath };
    const child = spawn(process.execPath, [
      join(repositoryRoot, "node_modules/vite-node/vite-node.mjs"),
      join(repositoryRoot, "tests/docker/support/tick-child.ts"),
    ], {
      cwd: repositoryRoot,
      env: { ...process.env, TICK_CHILD_CONFIG: JSON.stringify(childConfig) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childOutput = "";
    child.stdout?.on("data", (chunk: Buffer) => { childOutput += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { childOutput += chunk.toString("utf8"); });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

    try {
      // The child's tick is running the agent stage, holding the tick lock for the whole run.
      await vi.waitFor(async () => {
        expect(await stageContainers(runId, "agent"), `child output: ${childOutput.slice(-800)}`).toHaveLength(1);
      }, { timeout: 300_000, interval: 1_000 });

      const issue = new DrillIssueSource({ provider: "github", repository: REPOSITORY, issue_number: 1 });
      const parentRunner = new StagedDockerRunner({
        ...drillOptions({ image: runnerImage, artifactRoot, remote: repository.remote }),
        emergencyStopRequested: async () => await activeEmergencyStopMessage(dataDirectory) !== undefined,
      });
      const compose = () => ({
        controller: new Controller({
          emergencyStop: () => activeEmergencyStopMessage(dataDirectory),
          issue,
          runner: parentRunner,
          store: new FileRunStore(stateDirectory),
          artifacts: new FileRunArtifacts(artifactRoot),
          workflow: { id: "aidd", version: "1" },
          runnerImageDigest: runnerImage,
          adapterVersions: { issue: "drill", runner: "drill" },
          limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
          workspace: (_task, id) => ({ branch, artifact_dir: join(artifactRoot, id), working_dir: join(dataDirectory, "prepared", runId) }),
          modelDataPolicy: () => DRILL_POLICY,
          splitMessages: DRILL_SPLIT_MESSAGES,
        }),
        repositoryConfigs: fixedRepositoryConfigs([REPOSITORY]),
        pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
        stateDirectory,
      });
      const stopOut: string[] = [];
      const stopErr: string[] = [];
      const exitCode = await runCli(["stop", "--reason", REASON], {
        load: async () => ({ ...drillConfig(dataDirectory, repository, runnerImage), proxyImage }),
        compose,
        stdout: { write: (chunk: string) => { stopOut.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
        stderr: { write: (chunk: string) => { stopErr.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
        lockWaitMs: 180_000,
      });
      expect(exitCode, stopErr.join("")).toBe(0);
      expect(JSON.parse(stopOut.join(""))).toMatchObject({
        marker_read_under_lock: true,
        emergency_stop: { reason: REASON },
        pending_runs: [],
        runs: [expect.objectContaining({ run_id: runId, state: "blocked" })],
      });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }

    expect(await exited, `child output: ${childOutput.slice(-800)}`).toBe(0);
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      exitCode: number;
      calls: string[];
      blocked: Array<{ message: string; idempotencyKey: string }>;
      pullRequests: unknown[];
    };
    expect(report.exitCode).toBe(0);
    expect(report.calls).not.toContain("publishPullRequest");
    expect(report.calls).not.toContain("markDone");
    expect(report.pullRequests).toEqual([]);
    expect(report.blocked).toEqual([expect.objectContaining({ message: `Emergency stop: ${REASON}`, idempotencyKey: runId })]);
    expect(await stageContainers(runId, "agent")).toEqual([]);
    expect(await countLabeled(runId)).toEqual(ZERO);
    expect(await new FileRunStore(stateDirectory).load(runId)).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
    expect(git(repository.remote, ["for-each-ref", "--format=%(refname)"])).not.toContain(`refs/heads/${branch}`);
  }, 900_000);

  it("starts no publish stage once a stop is in force, and pushes nothing", async () => {
    const runId = testRunId("stop-gate");
    const branch = `aidd/owner-repo-1-${runId}`;
    const prepared = await prepareBaseBundle({
      repositoryDirectory: repository.source,
      remote: "upstream",
      repository: REPOSITORY,
      target: join(dataDirectory, "prepared", runId),
    });
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(requestFor(runId, branch, artifactDirectory, prepared.directory))}\n`, { mode: 0o600 });
    const runner = new StagedDockerRunner({
      ...drillOptions({ image: FAKE_IMAGE, artifactRoot, remote: repository.remote }),
      // The stop lands after ingest accepted the result, right before the publish stage would start.
      emergencyStopRequested: async (stage) => stage === "publish",
    });

    try {
      const run = await runner.launch(requestPath);
      await expect(runner.collect(run)).rejects.toBeInstanceOf(EmergencyStopError);
      await runner.cleanup(run);

      const limits = JSON.parse(await readFile(join(prepared.directory, "limits.json"), "utf8")) as { stages: Record<string, unknown> };
      expect(Object.keys(limits.stages)).toEqual(expect.arrayContaining(["ingest"]));
      expect(limits.stages).not.toHaveProperty("publish");
      expect(await countLabeled(runId)).toEqual(ZERO);
      expect(git(repository.remote, ["for-each-ref", "--format=%(refname)"])).not.toContain(`refs/heads/${branch}`);
    } finally {
      await teardownRun(runId, { runtime: RUNTIME }).catch(() => undefined);
    }
  }, 900_000);
});
