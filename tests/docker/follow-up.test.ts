import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { StagedDockerRunner, teardownRun } from "../../packages/platform-docker/src/index.js";
import { DOCKER_ENABLED, RUNTIME, ZERO, countLabeled, dockerOk, repositoryRoot, testRunId } from "./support/harness.js";
import {
  buildFixtureImage,
  createDrillRepository,
  DRILL_IMAGE_PREFIX,
  drillOptions,
  git,
  REPOSITORY,
  removeDirectory,
  scratchDirectory,
  stageContainers,
  type DrillRepository,
} from "./support/ops.js";

// Follow-up runs on real Docker. The pull request branch already exists on a local bare remote, and each run starts
// from its head. A fix is pushed fast-forward onto that branch; a branch that moved after dispatch is never
// overwritten (code=branch-moved); a no_changes run is ingested and publishes nothing; a stop during the agent stage
// pushes nothing and leaves nothing labeled. The model is the stub in tests/docker/fixtures/follow-up-claude (and
// slow-claude for the stop). Fake credentials only. Excluded from `npm test`; runs with `npm run test:docker`.

const FOLLOW_UP_IMAGE = `${DRILL_IMAGE_PREFIX}follow-up`;
const SLOW_IMAGE = `${DRILL_IMAGE_PREFIX}follow-up-slow`;
const AUTHOR = ["-c", "user.email=drill@example.invalid", "-c", "user.name=Drill"];

describe.skipIf(!DOCKER_ENABLED)("follow-up runs on real Docker", () => {
  const runIds: string[] = [];
  let repository: DrillRepository;
  let dataDirectory = "";
  let artifactRoot = "";

  beforeAll(async () => {
    await buildFixtureImage(FOLLOW_UP_IMAGE, join(repositoryRoot, "tests/docker/fixtures/follow-up-claude"));
    await buildFixtureImage(SLOW_IMAGE, join(repositoryRoot, "tests/docker/fixtures/slow-claude"));
    repository = await createDrillRepository();
    dataDirectory = await scratchDirectory("aidd-follow-up-data-");
    artifactRoot = join(dataDirectory, "artifacts");
    await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  }, 900_000);

  afterAll(async () => {
    await Promise.all(runIds.map((runId) => teardownRun(runId, { runtime: RUNTIME }).catch(() => undefined)));
    await dockerOk(["rmi", "-f", FOLLOW_UP_IMAGE, SLOW_IMAGE]).catch(() => undefined);
    if (repository !== undefined) await removeDirectory(repository.root);
    if (dataDirectory.length > 0) await removeDirectory(dataDirectory);
  }, 300_000);

  /** Opens a pull request branch with one commit on the remote, as an earlier Issue run would have. */
  function pullRequestBranch(label: string): { branch: string; head: string } {
    const branch = `aidd/owner-repo-1-${label}`;
    git(repository.source, ["checkout", "-q", "-B", branch, "main"]);
    git(repository.source, [...AUTHOR, "commit", "--allow-empty", "-q", "-m", `work ${label}`]);
    git(repository.source, ["push", "-q", repository.remote, branch]);
    const head = git(repository.source, ["rev-parse", "HEAD"]);
    git(repository.source, ["checkout", "-q", "main"]);
    return { branch, head };
  }

  /** Moves the remote branch the way a human push would, without touching the source clone's view of it. */
  function pushOnRemote(branch: string, from: string): string {
    git(repository.source, ["checkout", "-q", "-B", "human-push", from]);
    git(repository.source, [...AUTHOR, "commit", "--allow-empty", "-q", "-m", "human push"]);
    const moved = git(repository.source, ["rev-parse", "HEAD"]);
    git(repository.source, ["push", "-q", repository.remote, `${moved}:refs/heads/${branch}`]);
    git(repository.source, ["checkout", "-q", "main"]);
    return moved;
  }

  async function launchFollowUp(input: { label: string; image: string; body?: string; stop?: () => boolean }) {
    const runId = testRunId(`follow-up-${input.label}`);
    runIds.push(runId);
    const { branch, head } = pullRequestBranch(input.label);
    const prepared = await prepareBaseBundle({
      repositoryDirectory: repository.source,
      remote: repository.remote,
      repository: REPOSITORY,
      target: join(dataDirectory, "prepared", runId),
      baseBranch: branch,
      expectedSha: head,
    });
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      kind: "follow_up",
      task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
      issue_context: { title: "Drill", body: "Drill run", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, base_branch: "main", artifact_dir: artifactDirectory, working_dir: prepared.directory },
      follow_up: {
        pull_request: { number: 12, url: "https://github.com/owner/repo/pull/12" },
        head_sha: head,
        findings: [{ id: "review-1", kind: "review", author: "maintainer", body: input.body ?? "Handle the empty case." }],
      },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`, { mode: 0o600 });
    const runner = new StagedDockerRunner({
      ...drillOptions({ image: input.image, artifactRoot, remote: repository.remote }),
      ...(input.stop === undefined ? {} : { emergencyStopRequested: async () => input.stop!() }),
    });
    const launched = await runner.launch(requestPath);
    return { runId, branch, head, runner, launched };
  }

  it("pushes the fix fast-forward onto the pull request branch from its pinned head", async () => {
    const run = await launchFollowUp({ label: "push", image: FOLLOW_UP_IMAGE });

    const collected = await run.runner.collect(run.launched) as { status: string; artifacts: Record<string, string> };
    await run.runner.cleanup(run.launched);

    expect(run.launched.base_sha).toBe(run.head);
    expect(collected).toMatchObject({ status: "succeeded", artifacts: { branch: run.branch } });
    const tip = git(repository.remote, ["rev-parse", `refs/heads/${run.branch}`]);
    expect(tip).not.toBe(run.head);
    // Fast-forward: the earlier head is an ancestor of the new tip, and every evidence commit is on the branch.
    git(repository.remote, ["merge-base", "--is-ancestor", run.head, tip]);
    const dispositions = JSON.parse(collected.artifacts.dispositions ?? "[]") as Array<{ status: string; evidence?: string[] }>;
    expect(dispositions).toMatchObject([{ status: "fixed" }]);
    for (const commit of dispositions[0]!.evidence ?? []) git(repository.remote, ["merge-base", "--is-ancestor", commit, tip]);
    expect(await countLabeled(run.runId)).toEqual(ZERO);
  }, 900_000);

  it("refuses to publish with code=branch-moved when the branch moved after dispatch, and never overwrites it", async () => {
    const run = await launchFollowUp({ label: "moved", image: FOLLOW_UP_IMAGE });
    // The base bundle is prepared already; a human push now lands before the publish stage.
    const moved = pushOnRemote(run.branch, run.head);

    const collected = await run.runner.collect(run.launched) as { status: string; artifacts: Record<string, string> };
    await run.runner.cleanup(run.launched);

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("code=branch-moved");
    expect(git(repository.remote, ["rev-parse", `refs/heads/${run.branch}`])).toBe(moved);
    expect(await countLabeled(run.runId)).toEqual(ZERO);
  }, 900_000);

  it("ingests a no_changes result and publishes nothing", async () => {
    const run = await launchFollowUp({ label: "no-changes", image: FOLLOW_UP_IMAGE, body: "AIDD_TEST_NO_CHANGES" });

    const collected = await run.runner.collect(run.launched) as { status: string; artifacts: Record<string, string> };
    await run.runner.cleanup(run.launched);

    expect(collected.status).toBe("no_changes");
    expect(JSON.parse(collected.artifacts.dispositions ?? "[]")).toMatchObject([{ finding_id: "review-1", status: "rejected" }]);
    expect(git(repository.remote, ["rev-parse", `refs/heads/${run.branch}`])).toBe(run.head);
    expect(await countLabeled(run.runId)).toEqual(ZERO);
  }, 900_000);

  it("pushes nothing and leaves nothing labeled when a stop arrives during the agent stage", async () => {
    let stopped = false;
    const run = await launchFollowUp({ label: "stop", image: SLOW_IMAGE, stop: () => stopped });
    await vi.waitFor(async () => {
      expect(await stageContainers(run.runId, "agent")).toHaveLength(1);
    }, { timeout: 300_000, interval: 1_000 });

    // What `controller stop` does while a tick holds the lock: set the marker, then remove the run's containers.
    stopped = true;
    await teardownRun(run.runId, { runtime: RUNTIME });
    // The runner sees its agent container vanish and ends the run as failed; the controller's stop then blocks it
    // (tests/docker/ops-stop.test.ts drives that part). Nothing after the agent stage starts.
    const collected = await run.runner.collect(run.launched) as { status: string; artifacts: Record<string, string> };
    await run.runner.cleanup(run.launched);

    // The message depends on where the removal lands (container vanished, or its state could not be inspected).
    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });

    expect(git(repository.remote, ["rev-parse", `refs/heads/${run.branch}`])).toBe(run.head);
    expect(await countLabeled(run.runId)).toEqual(ZERO);
  }, 900_000);
});
