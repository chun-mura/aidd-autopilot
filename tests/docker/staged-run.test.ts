import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { reviewRiskOutcome } from "../../packages/core/src/index.js";
import {
  RUN_ID_LABEL,
  RUN_PROGRESS_FILE,
  readRunProgress,
  runDocker,
  StagedDockerRunner,
  teardownRun,
  type StagedRunnerOptions,
} from "../../packages/platform-docker/src/index.js";

// Real-Docker smoke for one fake run through every stage. The model is a stub claude (see
// tests/docker/fixtures/fake-claude), the remote is a local bare repository, and the secrets are
// fake. It is excluded from `npm test` and runs with `npm run test:docker`.

const enabled = process.env.AIDD_DOCKER_TESTS === "1";
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const RUNNER_IMAGE = "aidd-autopilot-runner:latest";
const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
const FAKE_IMAGE = "aidd-autopilot-runner:fake-claude-test";
const SPLIT_IMAGE = "aidd-autopilot-runner:fake-claude-split-test";
const MODEL_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const GITHUB_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const REPOSITORY = "owner/repo";
const RUNTIME = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();

describe.skipIf(!enabled)("staged run on real Docker", () => {
  const runId = randomUUID();
  const splitRunId = randomUUID();
  const scratch: string[] = [];
  let root = "";
  let remote = "";
  let source = "";
  let artifactRoot = "";
  let baseSha = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-smoke-"));
    scratch.push(root);
    const built = await runDocker({}, [
      "build", "-q", "-t", FAKE_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/fake-claude"),
    ]);
    expect(built.exitCode, built.stderr).toBe(0);
    const splitBuilt = await runDocker({}, [
      "build", "-q", "-t", SPLIT_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/fake-claude-split"),
    ]);
    expect(splitBuilt.exitCode, splitBuilt.stderr).toBe(0);

    remote = join(root, "remote.git");
    source = join(root, "source");
    artifactRoot = join(root, "artifacts");
    await mkdir(artifactRoot, { recursive: true });
    git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    git(root, ["init", "-q", "-b", "main", source]);
    git(source, ["-c", "user.email=smoke@example.invalid", "-c", "user.name=Smoke", "commit", "--allow-empty", "-q", "-m", "base"]);
    git(source, ["push", "-q", remote, "main"]);
    baseSha = git(source, ["rev-parse", "HEAD"]);
  }, 900_000);

  afterAll(async () => {
    await teardownRun(resourceNameFor(runId), { runtime: RUNTIME }).catch(() => undefined);
    await teardownRun(resourceNameFor(splitRunId), { runtime: RUNTIME }).catch(() => undefined);
    await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  }, 300_000);

  it("runs seed, agent, ingest and publish for one fake run, then leaves no run resource behind", async () => {
    const branch = `aidd/owner-repo-1-${runId}`;
    const prepared = await prepareBaseBundle({ repositoryDirectory: source, remote, repository: REPOSITORY, target: join(root, "prepared", runId) });
    expect(prepared.baseSha).toBe(baseSha);
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true });
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
      issue_context: { title: "Smoke", body: "Smoke run", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const launcher = new StagedDockerRunner(smokeOptions(FAKE_IMAGE, artifactRoot, remote));

    const launched = await launcher.launch(requestPath);
    const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string>; risk_path_matches?: string[] };
    await launcher.cleanup(launched);

    expect(collected).toMatchObject({ status: "succeeded", artifacts: { branch } });
    // The generic stub answers every phase with one JSON, which the strict risk schema rejects: the run still
    // succeeds, and the controller treats the missing classification as high risk.
    expect(collected.artifacts).not.toHaveProperty("review_risk");
    expect(collected.artifacts.review_risk_error).toBe("invalid_risk_artifact");
    // Ingest found no high-risk path (no rule declared), and the runner parent wrote that into the result.
    expect(collected.risk_path_matches).toEqual([]);
    const risk = reviewRiskOutcome(undefined, collected.artifacts, collected.risk_path_matches);
    expect(risk).toMatchObject({ label: "aidd:risk-high", apply: false });
    expect(risk.text).toContain("モデルの判定を読めなかったため、高リスクとして扱います (invalid_risk_artifact)。");
    const tip = git(remote, ["rev-parse", `refs/heads/${branch}`]);
    expect(Number(git(remote, ["rev-list", "--count", `${baseSha}..${tip}`]))).toBeGreaterThanOrEqual(1);
    await expect(access(join(artifactDirectory, "result.json"))).resolves.toBeUndefined();

    const limits = JSON.parse(await readFile(join(prepared.directory, "limits.json"), "utf8")) as {
      stages: Record<string, { host_config: Record<string, unknown> }>;
      teardown: { containers: number; volumes: number; networks: number };
    };
    expect(limits.teardown).toEqual({ containers: 0, volumes: 0, networks: 0 });
    // Docker reports capabilities in its CAP_ form, so the names are compared after normalizing.
    const agentHostConfig = limits.stages.agent?.host_config ?? {};
    expect(agentHostConfig.ReadonlyRootfs).toBe(true);
    expect(agentHostConfig.Memory).toBe(1024 * 1024 * 1024);
    expect(agentHostConfig.PidsLimit).toBe(256);
    // limits.json records HostConfig only; no stage record carries an Env key.
    for (const stage of Object.values(limits.stages)) expect(stage.host_config).not.toHaveProperty("Env");
    expect(JSON.stringify(limits)).not.toMatch(/"Env"/);
    expect(((agentHostConfig.CapAdd ?? []) as string[]).map((name) => name.replace(/^CAP_/, "")).sort()).toEqual(["SETGID", "SETUID"]);
    expect(JSON.stringify(limits)).not.toContain(MODEL_SECRET);
    // The runner parent left the last stage it started in the workspace, outside every container mount.
    expect(await readRunProgress(prepared.directory)).toMatchObject({ stage: "publish" });
    expect(await readdir(artifactDirectory)).not.toContain(RUN_PROGRESS_FILE);

    const listed = await runDocker({}, ["ps", "-aq", "--filter", `label=${RUN_ID_LABEL}=${resourceNameFor(runId)}`]);
    expect(listed.stdout.trim()).toBe("");
    for (const name of await readdir(artifactDirectory)) {
      expect(await readFile(join(artifactDirectory, name), "utf8")).not.toContain(MODEL_SECRET);
      expect(await readFile(join(artifactDirectory, name), "utf8")).not.toContain(GITHUB_SECRET);
    }
  }, 900_000);

  it("publishes the design-only branch of a split proposal through ingest and the publish stage", async () => {
    const branch = `aidd/owner-repo-2-${splitRunId}`;
    const prepared = await prepareBaseBundle({ repositoryDirectory: source, remote, repository: REPOSITORY, target: join(root, "prepared", splitRunId) });
    const artifactDirectory = join(artifactRoot, splitRunId);
    await mkdir(artifactDirectory, { recursive: true });
    const request: RunRequest = {
      schema_version: 1,
      run_id: splitRunId,
      task: { provider: "github", repository: REPOSITORY, issue_number: 2 },
      issue_context: { title: "Large", body: "Large change", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const launcher = new StagedDockerRunner(smokeOptions(SPLIT_IMAGE, artifactRoot, remote));

    const launched = await launcher.launch(requestPath);
    const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string>; risk_path_matches?: string[] };
    await launcher.cleanup(launched);

    expect(collected, JSON.stringify(collected)).toMatchObject({
      status: "split_proposed",
      artifacts: { branch, doc_path: "docs/design/split.md", split_trigger: "review" },
    });
    const tip = git(remote, ["rev-parse", `refs/heads/${branch}`]);
    expect(git(remote, ["diff", "--name-status", baseSha, tip])).toBe("A\tdocs/design/split.md");
  }, 900_000);
});

function smokeOptions(image: string, artifactRoot: string, remote: string): StagedRunnerOptions {
  return {
    image,
    proxyImage: PROXY_IMAGE,
    runtime: RUNTIME,
    artifactRoot,
    egress: { deps: ["registry.npmjs.org"], agent: ["api.anthropic.com"], publish: ["github.com"] },
    limits: {
      cpus: 1,
      memory: "1g",
      pidsLimit: 256,
      workspaceSize: "256m",
      tmpSize: "64m",
      outputSize: "768m",
      maxArtifactBytes: 16 * 1024 * 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      maxArtifactFiles: 100,
      ingestTimeoutSeconds: 60,
    },
    modelToken: MODEL_SECRET,
    modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN",
    runnerGitHubCredential: async () => ({ token: GITHUB_SECRET, expires_at: "2099-01-01T00:00:00Z" }),
    revokeRunnerGitHubCredential: async () => undefined,
    testing: { localPublishRemote: remote },
  };
}

function resourceNameFor(runId: string): string {
  return runId;
}

function git(cwd: string, arguments_: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...arguments_], { cwd, encoding: "utf8" }).trim();
}
