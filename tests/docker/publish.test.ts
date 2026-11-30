import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { publishBranch, PublishError } from "../../packages/runner/src/publish.js";
import {
  ExecFileCommandRunner,
  RUN_ID_LABEL,
  resourceRunId,
  runDocker,
  StagedDockerRunner,
  teardownRun,
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
} from "../../packages/platform-docker/src/index.js";
import {
  DOCKER_ENABLED,
  fakeSecret,
  PROXY_IMAGE,
  RUNNER_IMAGE,
  RUNTIME,
  repositoryRoot,
} from "./support/harness.js";

// AC-PRIV-007 (local bare remote only). The publish stage pushes one verified branch to a local
// bare repository through the same publishBranch code the container runs. GitHub-side enforcement
// (rulesets, PAT scope) is not tested here: it is 未確認 until aidd #230. Fake tokens only.

const AUTHOR = ["-c", "user.email=w5@example.invalid", "-c", "user.name=W5"];
const BRANCH = "aidd/issue-7";
const EXPIRES_LATER = "2099-01-01T00:00:00Z";
const EXPIRED = "2001-01-01T00:00:00Z";

describe.skipIf(!DOCKER_ENABLED)("publish to a local bare remote (AC-PRIV-007)", () => {
  let root = "";
  let remote = "";
  let bundle = "";
  let tip = "";
  let other = "";
  const token = fakeSecret();

  function git(cwd: string, args: string[]): string {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...AUTHOR, ...args], { cwd, encoding: "utf8" }).trim();
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-w5-publish-"));
    remote = join(root, "remote.git");
    const work = join(root, "work");
    git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    git(root, ["init", "-q", "-b", "main", work]);
    git(work, ["commit", "--allow-empty", "-q", "-m", "base"]);
    git(work, ["push", "-q", remote, "main"]);
    git(work, ["checkout", "-q", "-b", BRANCH]);
    git(work, ["commit", "--allow-empty", "-q", "-m", "work"]);
    tip = git(work, ["rev-parse", "HEAD"]);
    bundle = join(root, "branch.bundle");
    git(work, ["bundle", "create", bundle, `refs/heads/${BRANCH}`]);

    // A second bundle on another aidd branch and a non-fast-forward commit used by the force test.
    git(work, ["checkout", "-q", "main"]);
    git(work, ["checkout", "-q", "-b", "aidd/other"]);
    git(work, ["commit", "--allow-empty", "-q", "-m", "other"]);
    other = git(work, ["rev-parse", "HEAD"]);
    // The remote must hold this commit before the test can point its branch at it.
    git(work, ["push", "-q", remote, "aidd/other"]);
    git(work, ["checkout", "-q", BRANCH]);
  });

  afterAll(async () => {
    if (root.length > 0) await rm(root, { recursive: true, force: true });
  });

  function options(overrides: Partial<Parameters<typeof publishBranch>[0]> = {}) {
    return {
      bundlePath: bundle,
      branch: BRANCH,
      expectedTip: tip,
      remote,
      credential: { token, expiresAt: EXPIRES_LATER },
      testing: { allowLocalRemote: true as const },
      ...overrides,
    };
  }

  function remoteRefs(): string {
    return git(remote, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  }

  function remoteRef(branch: string): string {
    try {
      return git(remote, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    } catch {
      return "";
    }
  }

  it("pushes exactly the bundle tip to the requested aidd branch", async () => {
    const result = await publishBranch(options());
    expect(result).toEqual({ branch: BRANCH, tip });
    expect(remoteRef(BRANCH)).toBe(tip);
  });

  it.each([
    ["main", "main"],
    ["a tag", "refs/tags/v1"],
    ["another namespace", "release/1"],
    ["a traversal path", "aidd/../main"],
  ])("refuses to publish %s and writes nothing to the remote", async (_, branch) => {
    // Compare every ref, not one name: "main" and the traversal path both name existing refs.
    const before = remoteRefs();
    await expect(publishBranch(options({ branch }))).rejects.toMatchObject({ code: "branch-refused" });
    expect(remoteRefs()).toBe(before);
  });

  it("refuses a non-fast-forward update instead of forcing it", async () => {
    // Put a different commit on the remote branch so that the bundle tip is not a descendant.
    git(remote, ["update-ref", `refs/heads/${BRANCH}`, other]);
    const before = remoteRef(BRANCH);
    await expect(publishBranch(options())).rejects.toMatchObject({ code: "push-failed" });
    expect(remoteRef(BRANCH)).toBe(before);
    git(remote, ["update-ref", `refs/heads/${BRANCH}`, tip]);
  });

  it("stops with an expired token before any push and never falls back to another credential", async () => {
    const before = remoteRef(BRANCH);
    const error = await publishBranch(options({
      branch: "aidd/expired-check",
      credential: { token, expiresAt: EXPIRED },
    })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PublishError);
    expect((error as PublishError).code).toBe("token-expired");
    expect((error as PublishError).message).not.toContain(token);
    expect(remoteRef("aidd/expired-check")).toBe("");
    expect(remoteRef(BRANCH)).toBe(before);
  });

  it("refuses a bundle whose tip differs from the expected tip", async () => {
    await expect(publishBranch(options({ expectedTip: other }))).rejects.toMatchObject({ code: "tip-mismatch" });
  });

  it("refuses a remote that is not a production remote unless the test option is set", async () => {
    await expect(publishBranch(options({ testing: undefined }))).rejects.toMatchObject({ code: "remote-refused" });
  });
});

interface RecordedCall {
  arguments: readonly string[];
  stdout: string;
  stderr: string;
}

/**
 * Records every docker call's arguments and output. Standard input is not recorded, because that is
 * the one place a secret is meant to go, so a secret found in a recorded call is a real leak.
 */
class RecordingRunner implements CommandRunner {
  readonly calls: RecordedCall[] = [];
  private readonly inner = new ExecFileCommandRunner();

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    const result = await this.inner.run(invocation);
    this.calls.push({ arguments: invocation.arguments, stdout: result.stdout, stderr: result.stderr });
    return result;
  }
}

// AC-PRIV-005, AC-PRIV-006, AC-PRIV-007 (through the staged publish stage). The publish container runs
// behind the run's own proxy with an allowlist of example.com only, and pushes to an HTTPS URL on that
// host. GitHub is not contacted. The push cannot succeed, so the test asserts the HTTP answer the server
// gave, which only exists if the proxy path and the header credential reached it. Fake tokens only.

const FAKE_IMAGE = "aidd-autopilot-runner:fake-claude-test";
const REPOSITORY = "owner/repo";
const PUBLISH_REMOTE = "https://example.com/aidd-test/repo.git";

describe.skipIf(!DOCKER_ENABLED)("publish stage container through the per-run proxy to an HTTPS remote", () => {
  const runId = randomUUID();
  const githubToken = fakeSecret();
  const modelToken = fakeSecret();
  let root = "";
  let localRemote = "";
  let baseSha = "";
  let source = "";

  function gitIn(cwd: string, args: string[]): string {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.email=publish@example.invalid", "-c", "user.name=Publish", ...args], { cwd, encoding: "utf8" }).trim();
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-publish-https-"));
    const built = await runDocker({}, [
      "build", "-q", "-t", FAKE_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/fake-claude"),
    ]);
    expect(built.exitCode, built.stderr).toBe(0);
    localRemote = join(root, "remote.git");
    source = join(root, "source");
    gitIn(root, ["init", "-q", "--bare", "-b", "main", localRemote]);
    gitIn(root, ["init", "-q", "-b", "main", source]);
    gitIn(source, ["commit", "--allow-empty", "-q", "-m", "base"]);
    gitIn(source, ["push", "-q", localRemote, "main"]);
    baseSha = gitIn(source, ["rev-parse", "HEAD"]);
  }, 900_000);

  afterAll(async () => {
    await teardownRun(resourceRunId(runId), { runtime: RUNTIME }).catch(() => undefined);
    if (root.length > 0) await rm(root, { recursive: true, force: true });
  }, 300_000);

  it("pushes through the publish stage proxy and fails with the HTTP answer of the remote, with no secret in any recorded call", async () => {
    const branch = `aidd/owner-repo-1-${runId}`;
    const prepared = await prepareBaseBundle({
      repositoryDirectory: source,
      remote: localRemote,
      repository: REPOSITORY,
      target: join(root, "prepared", runId),
    });
    expect(prepared.baseSha).toBe(baseSha);
    const artifactRoot = join(root, "artifacts");
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true });
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
      issue_context: { title: "Publish", body: "Publish through the proxy", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const recorder = new RecordingRunner();
    const launcher = new StagedDockerRunner({
      image: FAKE_IMAGE,
      proxyImage: PROXY_IMAGE,
      runtime: RUNTIME,
      artifactRoot,
      egress: { deps: ["registry.npmjs.org"], agent: ["api.anthropic.com"], publish: ["example.com"] },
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
      modelToken,
      modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN",
      runnerGitHubCredential: async () => ({ token: githubToken, expires_at: "2099-01-01T00:00:00Z" }),
      revokeRunnerGitHubCredential: async () => undefined,
      commandRunner: recorder,
      testing: { publishRemote: PUBLISH_REMOTE },
    });

    const launched = await launcher.launch(requestPath);
    const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string> };
    await launcher.cleanup(launched);

    // The publish failure ends the run as a failed result. The server answered at HTTP level: the message names
    // the HTTP status, and no DNS or connect error.
    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    const message = collected.artifacts.message ?? "";
    // Printed so the verification document can quote the status the remote returned.
    console.log(`AIDD_W6_PUBLISH_OUTCOME ${message}`);
    expect(message).toMatch(/code=push-failed http_status=[1-5]\d\d/);
    expect(message).not.toMatch(/resolve|connect|askpass/iu);

    // The publish stage was the real container, with the run's network, the proxy, and the test remote.
    // The proxy is also labeled with the publish stage, but it is started detached, so it is skipped here.
    const publish = recorder.calls.find((call) => call.arguments[0] === "run"
      && !call.arguments.includes("-d")
      && call.arguments.includes(`dev.aidd-autopilot.stage=publish`));
    expect(publish, "publish stage was not started").toBeDefined();
    expect(publish!.arguments).toEqual(expect.arrayContaining([
      "--remote", PUBLISH_REMOTE, "--testing-remote", PUBLISH_REMOTE,
    ]));
    expect(publish!.arguments.join("\n")).toMatch(/HTTPS_PROXY=http:\/\/aap-/u);
    expect(publish!.arguments).not.toContain("bridge");

    // Neither secret appears in any recorded call, its arguments, its output, or an inspect result.
    for (const call of recorder.calls) {
      const text = `${call.arguments.join("\n")}\n${call.stdout}\n${call.stderr}`;
      expect(text).not.toContain(githubToken);
      expect(text).not.toContain(modelToken);
    }

    // Everything the run left on disk is free of the secrets, and the run leaves no labeled resource.
    for (const name of await readdir(artifactDirectory)) {
      expect(await readFile(join(artifactDirectory, name), "utf8")).not.toContain(githubToken);
    }
    const listed = await runDocker({}, ["ps", "-aq", "--filter", `label=${RUN_ID_LABEL}=${resourceRunId(runId)}`]);
    expect(listed.stdout.trim()).toBe("");
  }, 900_000);
});
