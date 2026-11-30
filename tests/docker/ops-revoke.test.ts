import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StagedDockerRunner, teardownRun } from "../../packages/platform-docker/src/index.js";
import { DOCKER_ENABLED, RUNTIME, testRunId, ZERO, countLabeled, dockerOk, repositoryRoot } from "./support/harness.js";
import {
  buildFixtureImage,
  createDrillRepository,
  DRILL_IMAGE_PREFIX,
  drillOptions,
  git,
  PAST,
  removeDirectory,
  requestFor,
  scratchDirectory,
  type DrillRepository,
} from "./support/ops.js";

// Credential revocation drill on real Docker. A runner GitHub token that expires before publication,
// or a remote that rejects the push, must end the run as a publish failure. Nothing is pushed, and no
// other credential is tried. The model token is not checked here: it is read once at launch, so
// rotating it does not stop a run that is already in flight. `controller stop` is the cut-off
// (see tests/docker/ops-stop.test.ts). Fake credentials and a local bare remote only.

const FAKE_IMAGE = `${DRILL_IMAGE_PREFIX}fake`;

describe.skipIf(!DOCKER_ENABLED)("credential revocation drill on real Docker", () => {
  let repository: DrillRepository;
  let scratch = "";
  let artifactRoot = "";
  const runIds: string[] = [];

  beforeAll(async () => {
    await buildFixtureImage(FAKE_IMAGE, join(repositoryRoot, "tests/docker/fixtures/fake-claude"));
    repository = await createDrillRepository();
    scratch = await scratchDirectory("aidd-ops-revoke-");
    artifactRoot = join(scratch, "artifacts");
    await mkdir(artifactRoot, { recursive: true });
  }, 900_000);

  afterAll(async () => {
    for (const id of runIds) await teardownRun(id, { runtime: RUNTIME }).catch(() => undefined);
    await dockerOk(["rmi", "-f", FAKE_IMAGE]).catch(() => undefined);
    if (repository !== undefined) await removeDirectory(repository.root);
    if (scratch.length > 0) await removeDirectory(scratch);
  }, 300_000);

  /** Runs one fake task through the staged runner and returns the collect outcome and the options used. */
  async function runWithRemote(remote: string, branch: string, expiresAt?: string) {
    const runId = testRunId("revoke");
    runIds.push(runId);
    const { prepareBaseBundle } = await import("../../apps/controller/src/main.js");
    const prepared = await prepareBaseBundle({
      repositoryDirectory: repository.source,
      remote: repository.remote,
      repository: "owner/repo",
      target: join(scratch, "prepared", runId),
    });
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true });
    const requestPath = join(artifactDirectory, "request.json");
    const request = requestFor(runId, branch, artifactDirectory, prepared.directory);
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const options = drillOptions({ image: FAKE_IMAGE, artifactRoot, remote, ...(expiresAt === undefined ? {} : { expiresAt }) });
    const runner = new StagedDockerRunner(options);
    const launched = await runner.launch(requestPath);
    const outcome = await runner.collect(launched).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await runner.cleanup(launched);
    return { runId, outcome, options };
  }

  function remoteBranches(remote: string): string[] {
    return git(remote, ["for-each-ref", "--format=%(refname)"]).split("\n").filter((line) => line.startsWith("refs/heads/aidd/"));
  }

  it("does not start the publish stage when the runner token would expire before publication, and tries no other credential", async () => {
    const branch = "aidd/owner-repo-1-expired";
    const { runId, outcome, options } = await runWithRemote(repository.remote, branch, PAST);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The host refuses the short-lived credential, so the publish stage never starts and the run fails.
    const failed = outcome.value as { status: string; artifacts: Record<string, string> };
    expect(failed).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(failed.artifacts.message).toContain("expires before the publish stage");
    expect(failed.artifacts.message).not.toContain(options.runnerToken);
    expect(remoteBranches(repository.remote)).toEqual([]);
    expect(await countLabeled(runId)).toEqual(ZERO);
  }, 900_000);

  it("does not fall back when the remote rejects the push", async () => {
    // A bare remote whose pre-receive hook rejects every update, as a revoked or read-only token would.
    const rejecting = join(repository.root, "rejecting.git");
    git(repository.root, ["init", "-q", "--bare", "-b", "main", rejecting]);
    git(repository.source, ["push", "-q", rejecting, "main"]);
    await writeFile(join(rejecting, "hooks", "pre-receive"), "#!/bin/sh\necho 'drill: remote rejects every update' >&2\nexit 1\n", { mode: 0o755 });
    await chmod(join(rejecting, "hooks", "pre-receive"), 0o755);

    const branch = "aidd/owner-repo-1-rejected";
    const { runId, outcome, options } = await runWithRemote(rejecting, branch);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // A permanent publish failure ends the run as a failed result that names the publish stage.
    const failed = outcome.value as { status: string; artifacts: Record<string, string> };
    expect(failed).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(failed.artifacts.message).toContain("Publish stage failed");
    expect(failed.artifacts.message).not.toContain(options.runnerToken);
    expect(remoteBranches(rejecting)).toEqual([]);
    expect(remoteBranches(repository.remote)).toEqual([]);
    expect(await countLabeled(runId)).toEqual(ZERO);
  }, 900_000);
});
