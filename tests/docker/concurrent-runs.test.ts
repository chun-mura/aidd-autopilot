import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Controller,
  FileRunArtifacts,
  FileRunStore,
  type IssueContext,
  type IssueSource,
  type PullRequestInput,
  type TaskRef,
} from "../../packages/core/src/index.js";
import { ensureControllerDataDirectory, prepareBaseBundle, runCli } from "../../apps/controller/src/main.js";
import { activeEmergencyStopMessage } from "../../apps/controller/src/emergency-stop.js";
import { runLockPath, withRunLock } from "../../apps/controller/src/run-worker.js";
import { fixedRepositoryConfigs } from "../../fixtures/repository-configs.js";
import { StagedDockerRunner, teardownRun } from "../../packages/platform-docker/src/index.js";
import { DOCKER_ENABLED, PROXY_IMAGE, RUNTIME, ZERO, countLabeled, dockerOk, repositoryRoot, testRunId } from "./support/harness.js";
import {
  buildFixtureImage,
  createDrillRepository,
  DRILL_IMAGE_PREFIX,
  DRILL_POLICY,
  DRILL_SPLIT_MESSAGES,
  drillConfig,
  drillOptions,
  git,
  imageIdOf,
  REPOSITORY,
  removeDirectory,
  scratchDirectory,
  stageContainers,
  type DrillRepository,
} from "./support/ops.js";

// max_concurrent_runs: 2 on real Docker (#25). One production tick (tick lock, every dispatch gate,
// including the docker info capacity check) dispatches two Issues. Each run is advanced by its own
// worker under its own run lock; the workers run in this process but outlive the tick, as a detached
// worker does. Both runs are in their agent stage at the same time, each on its own network and volumes.
// With the fake agent both reach a pull request; with the slow agent an emergency stop blocks both and
// leaves no labeled resource. Fake credentials only.

const FAKE_IMAGE = `${DRILL_IMAGE_PREFIX}fake-concurrent`;
const SLOW_IMAGE = `${DRILL_IMAGE_PREFIX}slow-concurrent`;
const REASON = "concurrent runs drill";

describe.skipIf(!DOCKER_ENABLED)("two runs at once on real Docker (max_concurrent_runs: 2)", () => {
  let repository: DrillRepository;
  const cleanup: string[] = [];

  beforeAll(async () => {
    await buildFixtureImage(FAKE_IMAGE, join(repositoryRoot, "tests/docker/fixtures/fake-claude"));
    await buildFixtureImage(SLOW_IMAGE, join(repositoryRoot, "tests/docker/fixtures/slow-claude"));
    repository = await createDrillRepository();
    // The tick's gates read origin as the configured repository; the bundles come from the local bare remote.
    git(repository.source, ["remote", "add", "origin", `https://github.com/${REPOSITORY}.git`]);
  }, 900_000);

  afterAll(async () => {
    for (const runId of cleanup) await teardownRun(runId, { runtime: RUNTIME }).catch(() => undefined);
    await dockerOk(["rmi", "-f", FAKE_IMAGE]).catch(() => undefined);
    await dockerOk(["rmi", "-f", SLOW_IMAGE]).catch(() => undefined);
    if (repository !== undefined) await removeDirectory(repository.root);
  }, 300_000);

  it("runs two Issues at the same time and publishes both", async () => {
    const drill = await concurrentDrill(repository, FAKE_IMAGE, ["concA", "concB"]);
    cleanup.push(...drill.runIds);

    try {
      expect(await drill.tick(), drill.stderr()).toBe(0);
      await vi.waitFor(async () => {
        for (const runId of drill.runIds) expect(await stageContainers(runId, "agent")).toHaveLength(1);
      }, { timeout: 300_000, interval: 250 });
      await drill.workersDone();

      for (const runId of drill.runIds) {
        expect(await drill.store.load(runId)).toMatchObject({ state: "succeeded", runner_cleanup_completed: true });
        expect(await countLabeled(runId)).toEqual(ZERO);
        expect(git(repository.remote, ["for-each-ref", "--format=%(refname)"])).toContain(`refs/heads/${drill.branchOf(runId)}`);
      }
      expect(drill.issues.pullRequests.map((pullRequest) => pullRequest.idempotency_key).sort()).toEqual([...drill.runIds].sort());
    } finally {
      await removeDirectory(drill.dataDirectory);
    }
  }, 900_000);

  it("blocks both in-flight runs on an emergency stop and leaves no labeled resource", async () => {
    const drill = await concurrentDrill(repository, SLOW_IMAGE, ["stopA", "stopB"]);
    cleanup.push(...drill.runIds);

    try {
      expect(await drill.tick(), drill.stderr()).toBe(0);
      await vi.waitFor(async () => {
        for (const runId of drill.runIds) expect(await stageContainers(runId, "agent")).toHaveLength(1);
      }, { timeout: 300_000, interval: 1_000 });

      const stopped = await drill.stop(REASON);
      await drill.workersDone();

      expect(stopped.exitCode, stopped.stderr).toBe(0);
      expect(stopped.output).toMatchObject({ pending_runs: [], emergency_stop: { reason: REASON } });
      for (const runId of drill.runIds) {
        expect(await drill.store.load(runId)).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
        expect(await countLabeled(runId)).toEqual(ZERO);
        expect(git(repository.remote, ["for-each-ref", "--format=%(refname)"])).not.toContain(`refs/heads/${drill.branchOf(runId)}`);
      }
      expect(drill.issues.pullRequests).toEqual([]);
      expect(drill.issues.blocked.map((entry) => entry.message)).toEqual([`Emergency stop: ${REASON}`, `Emergency stop: ${REASON}`]);
    } finally {
      await removeDirectory(drill.dataDirectory);
    }
  }, 900_000);
});

/** Two queued Issues. A state label change takes an Issue out of the listing, as on GitHub. */
class TwoIssueSource implements IssueSource {
  readonly blocked: Array<{ task: TaskRef; message: string }> = [];
  readonly pullRequests: PullRequestInput[] = [];
  private queued: TaskRef[] = [1, 2].map((issueNumber) => ({ provider: "github", repository: REPOSITORY, issue_number: issueNumber }));
  async listQueued(): Promise<TaskRef[]> { return [...this.queued]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "Drill", body: "Drill run", comments: [] }; }
  async markQueued(): Promise<void> {}
  async markRunning(task: TaskRef): Promise<void> { this.queued = this.queued.filter((entry) => entry.issue_number !== task.issue_number); }
  async markNeedsInfo(): Promise<void> {}
  async markBlocked(task: TaskRef, message: string): Promise<void> { this.blocked.push({ task, message }); }
  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
    this.pullRequests.push(input);
    return `https://example.invalid/pull/${input.idempotency_key}`;
  }
  async markDone(): Promise<void> {}
  async markSplitProposed(): Promise<void> {}
}

async function concurrentDrill(repository: DrillRepository, image: string, labels: [string, string]) {
  const runIds = labels.map((label) => testRunId(label));
  const dataDirectory = await scratchDirectory("aidd-concurrent-data-");
  const artifactRoot = join(dataDirectory, "artifacts");
  const stateDirectory = join(dataDirectory, "production", "runs");
  await ensureControllerDataDirectory(dataDirectory);
  await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  const prepared = new Map<string, string>();
  for (const runId of runIds) {
    prepared.set(runId, (await prepareBaseBundle({
      repositoryDirectory: repository.source,
      remote: repository.remote,
      repository: REPOSITORY,
      target: join(dataDirectory, "prepared", runId),
    })).directory);
  }
  const branchOf = (runId: string): string => `aidd/owner-repo-${runId}`;
  const issues = new TwoIssueSource();
  const runnerImage = await imageIdOf(image);
  const runner = new StagedDockerRunner({
    ...drillOptions({ image: runnerImage, artifactRoot, remote: repository.remote }),
    emergencyStopRequested: async () => await activeEmergencyStopMessage(dataDirectory) !== undefined,
  });
  const store = new FileRunStore(stateDirectory);
  const pendingIds = [...runIds];
  const controller = new Controller({
    emergencyStop: () => activeEmergencyStopMessage(dataDirectory),
    issue: issues,
    runner,
    store,
    artifacts: new FileRunArtifacts(artifactRoot),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: runnerImage,
    adapterVersions: { issue: "drill", runner: "drill" },
    limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
    workspace: (_task, runId) => ({ branch: branchOf(runId), artifact_dir: join(artifactRoot, runId), working_dir: prepared.get(runId)! }),
    modelDataPolicy: () => DRILL_POLICY,
    splitMessages: DRILL_SPLIT_MESSAGES,
    createRunId: () => pendingIds.shift()!,
  });
  const config = { ...drillConfig(dataDirectory, repository, runnerImage), proxyImage: await imageIdOf(PROXY_IMAGE), maxConcurrentRuns: 2 };
  const compose = () => ({
    controller,
    repositoryConfigs: fixedRepositoryConfigs([REPOSITORY]),
    pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
    stateDirectory,
  });
  const workers: Array<Promise<unknown>> = [];
  const startWorker = async (runId: string): Promise<void> => {
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    workers.push(withRunLock(runLockPath(stateDirectory, runId), async () => {
      locked?.();
      await controller.advance(runId);
    }).finally(() => locked?.()));
    await acquired;
  };
  const errors: string[] = [];
  const capture = (sink: string[]) => ({ write: (chunk: string) => { sink.push(String(chunk)); return true; } }) as unknown as NodeJS.WritableStream;
  return {
    runIds,
    dataDirectory,
    store,
    issues,
    branchOf,
    stderr: () => errors.join(""),
    tick: () => runCli(["tick"], { load: async () => config, compose, workers: startWorker, stdout: capture([]), stderr: capture(errors) }),
    stop: async (reason: string) => {
      const out: string[] = [];
      const err: string[] = [];
      const exitCode = await runCli(["stop", "--reason", reason], { load: async () => config, compose, stdout: capture(out), stderr: capture(err), lockWaitMs: 180_000 });
      return { exitCode, output: JSON.parse(out.join("")) as Record<string, unknown>, stderr: err.join("") };
    },
    workersDone: async () => { await Promise.all(workers); },
  };
}
