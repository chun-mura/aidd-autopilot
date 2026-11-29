import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { runDocker, StagedDockerRunner, type StagedRunnerOptions } from "../../packages/platform-docker/src/index.js";

// Real-Docker runs for repositories with no npm lockfile. Each declares its dependencies as a setup
// command, so the deps stage must fetch them through its allowlist and the run must still reach the
// agent and publish stages. The model is the stub claude from tests/docker/fixtures/fake-claude, the
// remote is a local bare repository, and the secrets are fake. Excluded from `npm test`; runs with
// `npm run test:docker`.

const enabled = process.env.AIDD_DOCKER_TESTS === "1";
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const RUNNER_IMAGE = "aidd-autopilot-runner:latest";
const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
const PROBE_IMAGE = "aidd-autopilot-runner:probe-claude-test";
const MODEL_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const GITHUB_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const RUNTIME = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();

const cases = [
  {
    name: "Python",
    fixture: "python-setup",
    repository: "owner/python-repo",
    commands: ["python3 -m venv .venv", ".venv/bin/pip install -r requirements.txt"],
    depsEgress: ["pypi.org", "files.pythonhosted.org"],
    // The agent stage imports six from the venv that the deps stage created, found through PATH.
    probe: "python=/workspace/repo/.venv/bin/python import=1.17.0",
  },
  {
    name: "Go",
    fixture: "go-setup",
    repository: "owner/go-repo",
    commands: ["go mod download"],
    depsEgress: ["proxy.golang.org", "sum.golang.org"],
    // The agent stage builds and tests with the module cache the deps stage filled, offline.
    probe: "go=vet+test ok GOMODCACHE=/workspace/cache/go/pkg/mod GOPROXY=off",
  },
] as const;

describe.skipIf(!enabled).each(cases)("deps setup for a $name repository on real Docker", (testCase) => {
  const runId = randomUUID();
  const scratch: string[] = [];
  let root = "";
  let remote = "";
  let source = "";
  let artifactRoot = "";
  let baseSha = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-deps-setup-"));
    scratch.push(root);
    const built = await runDocker({}, [
      "build", "-q", "-t", PROBE_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/probe-claude"),
    ]);
    expect(built.exitCode, built.stderr).toBe(0);

    remote = join(root, "remote.git");
    source = join(root, "source");
    artifactRoot = join(root, "artifacts");
    await mkdir(artifactRoot, { recursive: true });
    git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    await cp(join(repositoryRoot, "tests/docker/fixtures", testCase.fixture), source, { recursive: true });
    git(source, ["init", "-q", "-b", "main"]);
    git(source, ["add", "."]);
    git(source, ["-c", "user.email=smoke@example.invalid", "-c", "user.name=Smoke", "commit", "-q", "-m", "base"]);
    git(source, ["push", "-q", remote, "main"]);
    baseSha = git(source, ["rev-parse", "HEAD"]);
  }, 900_000);

  afterAll(async () => {
    await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  }, 300_000);

  it("runs the declared setup in the deps stage, then completes the run", async () => {
    const branch = `aidd/${testCase.fixture}-1-${runId}`;
    const prepared = await prepareBaseBundle({ repositoryDirectory: source, remote, repository: testCase.repository, target: join(root, "prepared", runId) });
    expect(prepared.baseSha).toBe(baseSha);
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true });
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task: { provider: "github", repository: testCase.repository, issue_number: 1 },
      issue_context: { title: `${testCase.name} smoke`, body: "Deps setup run", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
      setup: { commands: [...testCase.commands], allow_install_scripts: false, timeout_seconds: 600 },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const launcher = new StagedDockerRunner(setupOptions(PROBE_IMAGE, artifactRoot, remote, testCase.depsEgress));

    const launched = await launcher.launch(requestPath);
    const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string> };
    await launcher.cleanup(launched);

    expect(collected).toMatchObject({ status: "succeeded", artifacts: { branch } });
    const limits = JSON.parse(await readFile(join(prepared.directory, "limits.json"), "utf8")) as {
      stages: Record<string, { exit_code: number }>;
    };
    expect(limits.stages.deps?.exit_code).toBe(0);
    // The agent stage ran the toolchain against the prepared caches, and its output is on the branch.
    expect(git(remote, ["show", `${branch}:probe.txt`])).toContain(testCase.probe);
    // The venv is excluded from every commit, so the branch tree never carries it.
    expect(git(remote, ["ls-tree", "-r", "--name-only", branch])).not.toMatch(/^\.venv\//mu);
    expect(JSON.stringify(limits)).not.toContain(MODEL_SECRET);
    expect(JSON.stringify(limits)).not.toContain(GITHUB_SECRET);
  }, 900_000);
});

function setupOptions(image: string, artifactRoot: string, remote: string, depsEgress: readonly string[]): StagedRunnerOptions {
  return {
    image,
    proxyImage: PROXY_IMAGE,
    runtime: RUNTIME,
    artifactRoot,
    egress: { deps: depsEgress, agent: ["api.anthropic.com"], publish: ["github.com"] },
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

function git(cwd: string, arguments_: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...arguments_], { cwd, encoding: "utf8" }).trim();
}
