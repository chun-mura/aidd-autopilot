import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { reviewRiskOutcome } from "../../packages/core/src/index.js";
import { runDocker, StagedDockerRunner, type StagedRunnerOptions } from "../../packages/platform-docker/src/index.js";

// Real-Docker run of harness verification. The fixture repository declares `sh check.sh`, which fails
// until state.txt says "fixed". The workflow must run it itself in the agent stage (as the workflow
// identity, without the model credential), hand its output to the fix phase, and run it again. The model is
// the stub claude from tests/docker/fixtures/harness-claude, which fixes state.txt only in the fix phase.
// Excluded from `npm test`; runs with `npm run test:docker`.

const enabled = process.env.AIDD_DOCKER_TESTS === "1";
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const RUNNER_IMAGE = "aidd-autopilot-runner:latest";
const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
const STUB_IMAGE = "aidd-autopilot-runner:harness-claude-test";
const MODEL_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const GITHUB_SECRET = `AIDD_FAKE_SECRET_${randomBytes(8).toString("hex")}`;
const RUNTIME = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
const REPOSITORY = "owner/harness-repo";

describe.skipIf(!enabled)("harness verification on real Docker", () => {
  const runId = randomUUID();
  const scratch: string[] = [];
  let root = "";
  let remote = "";
  let source = "";
  let artifactRoot = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-harness-verify-"));
    scratch.push(root);
    const built = await runDocker({}, [
      "build", "-q", "-t", STUB_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/harness-claude"),
    ]);
    expect(built.exitCode, built.stderr).toBe(0);

    remote = join(root, "remote.git");
    source = join(root, "source");
    artifactRoot = join(root, "artifacts");
    await mkdir(artifactRoot, { recursive: true });
    git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    await cp(join(repositoryRoot, "tests/docker/fixtures/harness-verify"), source, { recursive: true });
    git(source, ["init", "-q", "-b", "main"]);
    git(source, ["add", "."]);
    git(source, ["-c", "user.email=smoke@example.invalid", "-c", "user.name=Smoke", "commit", "-q", "-m", "base"]);
    git(source, ["push", "-q", remote, "main"]);
  }, 900_000);

  afterAll(async () => {
    await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  }, 300_000);

  it("runs the declared command in the agent stage, passes its failure to the fix phase, and passes on the re-run", async () => {
    const branch = `aidd/harness-verify-1-${runId}`;
    const prepared = await prepareBaseBundle({ repositoryDirectory: source, remote, repository: REPOSITORY, target: join(root, "prepared", runId) });
    const artifactDirectory = join(artifactRoot, runId);
    await mkdir(artifactDirectory, { recursive: true });
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
      issue_context: { title: "Harness smoke", body: "Harness verification run", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
      workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
      verify: { commands: ["sh check.sh"], timeout_seconds: 60 },
      // state.txt is changed by the fix phase, so the workflow's own path check must make the level high.
      review_risk: { mode: "label", high_risk_paths: ["state.txt"] },
    };
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const launcher = new StagedDockerRunner(options(artifactRoot, remote));

    const launched = await launcher.launch(requestPath);
    const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string>; risk_path_matches?: string[] };
    await launcher.cleanup(launched);

    expect(collected).toMatchObject({ status: "succeeded", artifacts: { branch } });
    const harness = JSON.parse(collected.artifacts.harness_verification ?? "null") as { runs: Array<{ attempt: number; commands: Array<{ command: string; exit_code: number | null }> }> };
    // Attempt 1 fails (exit 1, not 3: the credential was not visible), attempt 2 follows the fix phase.
    expect(harness.runs.slice(0, 2)).toMatchObject([
      { attempt: 1, commands: [{ command: "sh check.sh", exit_code: 1 }] },
      { attempt: 2, commands: [{ command: "sh check.sh", exit_code: 0 }] },
    ]);
    expect(harness.runs.at(-1)?.commands[0]?.exit_code).toBe(0);
    // The fix phase saw the failing command's output, and its fix is on the branch.
    expect(git(remote, ["show", `${branch}:fix-saw-output.txt`])).not.toBe("0");
    expect(git(remote, ["show", `${branch}:state.txt`])).toBe("fixed");
    // Recorded for the verification document, not asserted: same-uid processes whose /proc environ still
    // names a model credential (the workflow's exec-time copy). See README "ハーネス検証".
    const procEnviron = git(remote, ["show", `${branch}:proc-environ.txt`]);
    expect(procEnviron).toMatch(/^PROC_ENVIRON_CREDENTIAL_PROCESSES=(\d+|unknown)$/u);
    console.info(`harness-verify: ${procEnviron}`);
    // Review risk: the stub answers the risk phase with a valid low assessment, and the path rule from the
    // request raises it to high. The controller's section is rendered from the same artifact.
    expect(collected.artifacts).not.toHaveProperty("review_risk_error");
    expect(JSON.parse(collected.artifacts.review_risk ?? "null")).toEqual({
      level: "high",
      model: { level: "low", reasons: ["高リスク領域に該当しない (fixture)"], checklist: ["state.txt の変更を確認する"] },
      matched_rules: ["state.txt"],
    });
    // The trusted match comes from the ingest stage (every commit), written into the result by the runner parent.
    expect(collected.risk_path_matches).toEqual(["state.txt"]);
    const risk = reviewRiskOutcome(request.review_risk, collected.artifacts, collected.risk_path_matches);
    expect(risk).toMatchObject({ label: "aidd:risk-high", apply: true });
    expect(risk.text).toContain("高リスクのパス規則に一致した変更があります (ingest がすべてのコミットで照合):\n- `state.txt`");
    expect(risk.text).toContain("### 確認観点\n\n- [ ] state.txt の変更を確認する");
    // Command output never enters the result artifacts.
    expect(JSON.stringify(collected.artifacts)).not.toContain("HARNESS_MARKER_FAIL");
    expect(JSON.stringify(collected)).not.toContain(MODEL_SECRET);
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

function git(cwd: string, arguments_: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...arguments_], { cwd, encoding: "utf8" }).trim();
}
