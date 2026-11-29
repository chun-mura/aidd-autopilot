import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ControllerConfig } from "../../apps/controller/src/config.js";
import { fixedRepositoryConfigs } from "../../fixtures/repository-configs.js";
import { runCli } from "../../apps/controller/src/main.js";
import { DOCKER_ENABLED, RUNTIME, RUNNER_IMAGE, dockerOk, repositoryRoot, testRunId } from "./support/harness.js";
import { REPOSITORY, DRILL_POLICY, scratchDirectory, removeDirectory } from "./support/ops.js";

// Image verification on real Docker. Two locally built images are pinned by their image IDs and must pass
// `controller verify-images` and the dispatch gate. A fabricated digest, and a name@sha256 reference that
// no local repository digest matches, must be refused. Locally built images have no repository digests,
// so only the bare-ID form can pass here. The dispatch case checks that tick stops before any controller
// work starts. Images are labeled with this run's id and removed by that label only.

const LABEL = "dev.aidd-autopilot.run-id";
const FABRICATED = `sha256:${"0".repeat(64)}`;

describe.skipIf(!DOCKER_ENABLED)("image pin verification on real Docker", () => {
  const runId = testRunId("verify");
  const runnerTag = `aidd-autopilot-runner:ops-drill-verify-runner-${runId}`;
  const proxyTag = `aidd-autopilot-runner:ops-drill-verify-proxy-${runId}`;
  let runnerId = "";
  let proxyId = "";
  let dataDirectory = "";

  beforeAll(async () => {
    const fixtures = join(repositoryRoot, "tests/docker/fixtures");
    await dockerOk(["build", "-q", "--label", `${LABEL}=${runId}`, "-t", runnerTag, "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`, join(fixtures, "slow-claude")]);
    await dockerOk(["build", "-q", "--label", `${LABEL}=${runId}`, "-t", proxyTag, "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`, join(fixtures, "hostile-claude")]);
    runnerId = (await dockerOk(["image", "inspect", "--format", "{{.Id}}", runnerTag])).trim();
    proxyId = (await dockerOk(["image", "inspect", "--format", "{{.Id}}", proxyTag])).trim();
    dataDirectory = await scratchDirectory("aidd-verify-images-");
  }, 900_000);

  afterAll(async () => {
    const ids = (await dockerOk(["images", "-q", "--filter", `label=${LABEL}=${runId}`]).catch(() => ""))
      .split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    if (ids.length > 0) await dockerOk(["rmi", "-f", ...new Set(ids)]).catch(() => undefined);
    if (dataDirectory.length > 0) await removeDirectory(dataDirectory);
  }, 300_000);

  function config(runnerImage: string, proxyImage: string): ControllerConfig {
    return {
      repositories: [REPOSITORY],
      controllerGithubToken: "controller-token",
      runnerGithubToken: "runner-token",
      runnerGithubTokenExpiresAt: "2099-01-01T00:00:00Z",
      runnerModelToken: "model-token",
      runnerModelAuthMode: "oauth",
      runnerImage,
      repositoryWorkspaces: { [REPOSITORY]: join(dataDirectory, "source") },
      repositoryModelDataPolicies: { [REPOSITORY]: DRILL_POLICY },
      dataDirectory,
      egress: "allowlist",
      egressAllowlist: { deps: [], agent: [], publish: [] },
      proxyImage,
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

  async function verify(settings: ControllerConfig) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["verify-images"], {
      load: async () => settings,
      compose: () => ({ controller: {} as never, repositoryConfigs: fixedRepositoryConfigs([REPOSITORY]), pullRequestPolicy: {} as never, stateDirectory: join(dataDirectory, "production", "runs") }),
      stdout: { write: (chunk: string) => { stdout.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
      stderr: { write: (chunk: string) => { stderr.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
    });
    return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
  }

  it("passes for locally built images pinned by ID, and records the local IDs", async () => {
    const result = await verify(config(runnerId, proxyId));

    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      expect.objectContaining({ role: "runner", ok: true, image_id: runnerId }),
      expect.objectContaining({ role: "proxy", ok: true, image_id: proxyId }),
    ]);
  });

  it("refuses a fabricated runner digest that no local image has", async () => {
    const result = await verify(config(FABRICATED, proxyId));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`runner image ${FABRICATED}: not present locally`);
  });

  it("refuses a fabricated proxy digest, even when the runner digest is valid", async () => {
    const result = await verify(config(runnerId, `aidd-autopilot-proxy@${FABRICATED}`));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("proxy image aidd-autopilot-proxy@");
  });

  it("refuses a name@sha256 reference when no local repository digest matches it", async () => {
    const result = await verify(config(`${runnerTag.split(":")[0]}@${runnerId}`, proxyId));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("runner image");
  });

  it("dispatch refuses a fabricated pinned digest before the controller starts any work", async () => {
    const calls: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["tick"], {
      load: async () => config(FABRICATED, proxyId),
      compose: () => ({
        controller: {
          reconcile: async () => { calls.push("reconcile"); },
          retry: async () => { calls.push("retry"); },
          tick: async () => { calls.push("tick"); },
        } as never,
        repositoryConfigs: fixedRepositoryConfigs([REPOSITORY]),
        pullRequestPolicy: { assertPullRequestRequired: async () => { calls.push("protect"); } },
        stateDirectory: join(dataDirectory, "production", "runs"),
      }),
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
      stderr: { write: (chunk: string) => { stderr.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
    });

    expect(exitCode).toBe(1);
    expect(stderr.join("")).toContain("Production dispatch refused: runner image");
    expect(calls).not.toContain("tick");
    expect(calls).not.toContain("protect");
  });
});
