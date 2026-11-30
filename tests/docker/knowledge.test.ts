import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { runDocker, StagedDockerRunner, type StagedRunnerOptions } from "../../packages/platform-docker/src/index.js";
import {
  FIXTURE_BRANCH,
  FIXTURE_KNOWLEDGE_BRANCH,
  produceRun,
  readReport,
  type BranchStep,
  type ProducedRun,
} from "../../packages/runner/test/support/ingest-fixture.js";
import { DOCKER_ENABLED, docker, expectNothingLeft, repositoryRoot, RUNNER_IMAGE, RUNTIME, testRunId } from "./support/harness.js";

// Real-Docker drill for knowledge proposals (Issue #30).
// 1. The ingest container accepts an append-only .md change on the knowledge branch and rejects a removed line, a
//    path outside knowledge.paths, and a non-.md file, each without changing the work branch's verdict.
// 2. A staged run with the knowledge-claude stub writes the knowledge branch from the base commit, ingest accepts
//    it, and the publish stage pushes the work branch and then the knowledge branch to a local bare remote.
// Excluded from `npm test`; runs with `npm run test:docker`.

const STUB_IMAGE = "aidd-autopilot-runner:knowledge-claude-test";
const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
const MODEL_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const GITHUB_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const REPOSITORY = "owner/knowledge-repo";
const INGEST_RUN_ID = testRunId("knowledge-ingest");
const ROOTS: string[] = [];

describe.skipIf(!DOCKER_ENABLED)("knowledge ingest inside its own container", () => {
  afterAll(async () => {
    await expectNothingLeft(INGEST_RUN_ID);
    for (const root of ROOTS) execFileSync("rm", ["-rf", root]);
  }, 300_000);

  async function ingest(steps: BranchStep[]): Promise<{ exitCode: number; report: Record<string, unknown> }> {
    const produced: ProducedRun = await produceRun({ roots: ROOTS, baseFiles: { "CLAUDE.md": "# T\n- keep\n" }, knowledgeSteps: steps });
    await chmod(dirname(produced.inputDirectory), 0o755);
    await chmod(produced.inputDirectory, 0o755);
    await mkdir(produced.outputDirectory, { recursive: true });
    await chmod(produced.outputDirectory, 0o777);
    const result = await docker([
      "run", "--rm",
      "--label", `dev.aidd-autopilot.run-id=${INGEST_RUN_ID}`,
      "--network", "none",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "10000:10000",
      "--tmpfs", "/scratch:rw,size=64m,mode=0700,uid=10000,gid=10000",
      "--mount", `type=bind,source=${produced.inputDirectory},target=/run/aidd-output,readonly`,
      "--mount", `type=bind,source=${produced.outputDirectory},target=/quarantine`,
      "--entrypoint", "node", RUNNER_IMAGE,
      "/opt/aidd-autopilot/ingest.js",
      "--input", "/run/aidd-output",
      "--output", "/quarantine",
      "--base", produced.base,
      "--branch", FIXTURE_BRANCH,
      "--scratch-dir", "/scratch",
      "--knowledge-path", "CLAUDE.md",
      "--knowledge-path", "docs/agents/**",
      "--knowledge-branch", FIXTURE_KNOWLEDGE_BRANCH,
      "--knowledge-max-added-lines", "40",
      "--knowledge-max-bytes", "4096",
    ]);
    return { exitCode: result.exitCode, report: await readReport(produced.outputDirectory) };
  }

  it("accepts an append-only change to a knowledge file", async () => {
    const { exitCode, report } = await ingest([{ path: "CLAUDE.md", contents: "# T\n- keep\n- new\n" }]);
    expect(exitCode).toBe(0);
    expect(report).toMatchObject({
      verdict: "accept",
      knowledge: { proposal: { verdict: "accept", reasons: [], files: [{ path: "CLAUDE.md", added_lines: 1 }] } },
    });
    console.info(`knowledge-ingest accept: ${JSON.stringify(report.knowledge)}`);
  }, 120_000);

  it.each<[string, BranchStep[], string]>([
    ["a removed line", [{ path: "CLAUDE.md", contents: "# T\n- new\n" }], "knowledge-not-append:CLAUDE.md"],
    ["a path outside knowledge.paths", [{ path: "src/notes.md", contents: "x\n" }], "knowledge-not-knowledge-file:src/notes.md"],
    ["a non-.md file", [{ path: "docs/agents/notes.txt", contents: "x\n" }], "knowledge-not-knowledge-file:docs/agents/notes.txt"],
  ])("rejects only the proposal for %s", async (_name, steps, reason) => {
    const { exitCode, report } = await ingest(steps);
    expect(exitCode).toBe(0);
    expect(report.verdict).toBe("accept");
    const proposal = (report.knowledge as { proposal: { verdict: string; reasons: string[] } }).proposal;
    expect(proposal.verdict).toBe("reject");
    expect(proposal.reasons).toContain(reason);
    console.info(`knowledge-ingest reject: ${reason}`);
  }, 120_000);
});

describe.skipIf(!DOCKER_ENABLED)("knowledge proposal through a staged run", () => {
  const runId = randomUUID();
  const scratch: string[] = [];
  let root = "";
  let remote = "";
  let source = "";
  let artifactRoot = "";
  let base = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-knowledge-"));
    scratch.push(root);
    const built = await runDocker({}, [
      "build", "-q", "-t", STUB_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/knowledge-claude"),
    ]);
    expect(built.exitCode, built.stderr).toBe(0);
    remote = join(root, "remote.git");
    source = join(root, "source");
    artifactRoot = join(root, "artifacts");
    await mkdir(artifactRoot, { recursive: true });
    await mkdir(source, { recursive: true });
    git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    git(source, ["init", "-q", "-b", "main"]);
    await writeFile(join(source, "CLAUDE.md"), "# 方針\n\n## 検証\n- テストは npm test\n");
    await writeFile(join(source, "README.md"), "fixture\n");
    git(source, ["add", "."]);
    git(source, ["-c", "user.email=smoke@example.invalid", "-c", "user.name=Smoke", "commit", "-q", "-m", "base"]);
    git(source, ["push", "-q", remote, "main"]);
    base = git(source, ["rev-parse", "HEAD"]);
  }, 900_000);

  afterAll(async () => {
    await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  }, 300_000);

  it("writes the knowledge branch from the base, passes ingest, and pushes it after the work branch", async () => {
    const branch = `aidd/knowledge-1-${runId}`;
    const prepared = await prepareBaseBundle({ repositoryDirectory: source, remote, repository: REPOSITORY, target: join(root, "prepared", runId) });
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true });
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
      issue_context: { title: "Knowledge smoke", body: "Knowledge proposal run", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
      knowledge: { enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5 },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const launcher = new StagedDockerRunner(options(artifactRoot, remote));

    const launched = await launcher.launch(requestPath);
    const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string> };
    await launcher.cleanup(launched);

    const knowledgeBranch = `${branch}-knowledge`;
    expect(collected).toMatchObject({
      status: "succeeded",
      artifacts: {
        branch,
        knowledge_branch: knowledgeBranch,
        knowledge_files: JSON.stringify([{ path: "CLAUDE.md", added_lines: 1 }]),
        knowledge_summary: "検証のコマンドを CLAUDE.md に足す (fixture)",
      },
    });
    expect(collected.artifacts).not.toHaveProperty("knowledge_rejected");
    // Both branches reached the remote. The knowledge branch is one commit on the base, appended to the 検証 section,
    // and the work branch never contains the knowledge change.
    expect(git(remote, ["rev-parse", `${knowledgeBranch}^`])).toBe(base);
    expect(git(remote, ["show", `${knowledgeBranch}:CLAUDE.md`])).toBe("# 方針\n\n## 検証\n- テストは npm test\n- ドリルでは make drill を使う");
    expect(git(remote, ["show", `${branch}:CLAUDE.md`])).toBe("# 方針\n\n## 検証\n- テストは npm test");
    expect(git(remote, ["merge-base", "--is-ancestor", base, branch])).toBe("");
    console.info(`knowledge-run: work=${git(remote, ["rev-parse", branch])} knowledge=${git(remote, ["rev-parse", knowledgeBranch])} base=${base}`);
    expect(JSON.stringify(collected)).not.toContain(MODEL_SECRET);
    expect(JSON.stringify(collected)).not.toContain(GITHUB_SECRET);
  }, 900_000);
});

function options(artifactRoot: string, remote: string): StagedRunnerOptions {
  return {
    image: STUB_IMAGE,
    proxyImage: PROXY_IMAGE,
    runtime: RUNTIME,
    artifactRoot,
    egress: { deps: ["registry.npmjs.org"], agent: ["api.anthropic.com"], publish: ["github.com"] },
    limits: {
      cpus: 1,
      memory: "1g",
      pidsLimit: 256,
      workspaceSize: "1g",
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

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
