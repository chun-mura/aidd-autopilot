import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControllerConfig } from "../src/config.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { assertImagePins, checkImagePins, digestOf } from "../src/image-pins.js";
import { runCli } from "../src/main.js";

// Records the spawn options image-pins uses. execFile ignores argv0, so the spy is how the test sees it.
const spawns = vi.hoisted(() => [] as Array<{ command: string; options: Record<string, unknown> }>);
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((command: string, arguments_: readonly string[], options: Record<string, unknown>) => {
    spawns.push({ command, options });
    return original.spawn(command, [...arguments_], options);
  }) as typeof original.spawn;
  return { ...original, spawn };
});

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const RUNNER_ID = `sha256:${"a".repeat(64)}`;
const PROXY_ID = `sha256:${"b".repeat(64)}`;
const PULLED_REF = `registry.example.test/aidd/proxy@sha256:${"c".repeat(64)}`;
const OTHER_DIGEST_REF = `registry.example.test/aidd/proxy@sha256:${"d".repeat(64)}`;
const ALIAS_ID = `sha256:${"e".repeat(64)}`;
const FABRICATED = `sha256:${"0".repeat(64)}`;

/**
 * A stand-in container runtime. `image inspect <ref>` answers from a fixed table and fails for any
 * other reference, the way the real CLI does for an image that is not present.
 */
async function fakeRuntime(table: Record<string, { Id: string; RepoDigests?: string[] }>): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-image-pins-")));
  temporaryDirectories.push(directory);
  const path = join(directory, "docker");
  const cases = Object.entries(table).map(([ref, inspected]) => {
    const body = JSON.stringify({ Id: inspected.Id, RepoDigests: inspected.RepoDigests ?? [] });
    return `  '${ref}') printf '%s\\n' '${body}' ;;`;
  });
  await writeFile(path, [
    "#!/bin/sh",
    "[ \"$1 $2\" = 'image inspect' ] || exit 2",
    "case \"$5\" in",
    ...cases,
    "  *) echo 'Error: No such image' >&2; exit 1 ;;",
    "esac",
    "",
  ].join("\n"));
  await chmod(path, 0o755);
  return path;
}

const STANDARD_TABLE = {
  [RUNNER_ID]: { Id: RUNNER_ID },
  [PULLED_REF]: { Id: PROXY_ID, RepoDigests: [PULLED_REF] },
  [ALIAS_ID]: { Id: PROXY_ID },
};

describe("image pins", () => {
  it("starts the runtime with the configured argv0 and leaves argv0 unset when none is given", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);
    spawns.length = 0;

    await checkImagePins(runtime, [{ role: "runner", ref: RUNNER_ID }], "docker");
    await checkImagePins(runtime, [{ role: "runner", ref: RUNNER_ID }]);

    expect(spawns.map(({ command, options }) => [command, options.argv0])).toEqual([
      [runtime, "docker"],
      [runtime, undefined],
    ]);
  });

  it("accepts a bare digest that equals the local image ID and a reference with a matching repository digest", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);

    const checks = await checkImagePins(runtime, [{ role: "runner", ref: RUNNER_ID }, { role: "proxy", ref: PULLED_REF }]);

    expect(checks).toEqual([
      { role: "runner", ref: RUNNER_ID, ok: true, image_id: RUNNER_ID },
      { role: "proxy", ref: PULLED_REF, ok: true, image_id: PROXY_ID },
    ]);
    await expect(assertImagePins(runtime, [{ role: "runner", ref: RUNNER_ID }])).resolves.toBeUndefined();
  });

  it("refuses a fabricated digest that is not present locally", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);

    const checks = await checkImagePins(runtime, [{ role: "runner", ref: FABRICATED }]);

    expect(checks[0]).toMatchObject({ ok: false, problem: "not present locally (docker image inspect failed)" });
    await expect(assertImagePins(runtime, [{ role: "runner", ref: FABRICATED }])).rejects.toThrow(
      `Production dispatch refused: runner image ${FABRICATED}: not present locally`,
    );
  });

  it("refuses a reference whose digest is not among the local repository digests", async () => {
    const runtime = await fakeRuntime({ [OTHER_DIGEST_REF]: { Id: PROXY_ID, RepoDigests: [PULLED_REF] } });

    const checks = await checkImagePins(runtime, [{ role: "proxy", ref: OTHER_DIGEST_REF }]);

    expect(checks[0]).toMatchObject({ ok: false, problem: "no local repository digest matches the pinned reference" });
  });

  it("refuses a bare digest that resolves to a different local image ID", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);

    const checks = await checkImagePins(runtime, [{ role: "proxy", ref: ALIAS_ID }]);

    expect(checks[0]).toMatchObject({ ok: false, image_id: PROXY_ID });
    expect(checks[0]?.problem).toContain("does not match the pinned digest");
  });

  it("matches a repository digest across the tag and docker.io normalization Docker applies", async () => {
    const digest = `sha256:${"f".repeat(64)}`;
    const runtime = await fakeRuntime({
      // Docker reports RepoDigests fully qualified, so the pinned reference must be normalized to match.
      [`aidd/proxy:v1@${digest}`]: { Id: PROXY_ID, RepoDigests: [`docker.io/aidd/proxy@${digest}`] },
      [`busybox@${digest}`]: { Id: PROXY_ID, RepoDigests: [`docker.io/library/busybox@${digest}`] },
      [`index.docker.io/aidd/proxy@${digest}`]: { Id: PROXY_ID, RepoDigests: [`docker.io/aidd/proxy@${digest}`] },
    });

    const checks = await checkImagePins(runtime, [
      { role: "proxy", ref: `aidd/proxy:v1@${digest}` },
      { role: "proxy", ref: `busybox@${digest}` },
      { role: "proxy", ref: `index.docker.io/aidd/proxy@${digest}` },
    ]);

    expect(checks.map((check) => check.ok)).toEqual([true, true, true]);
  });

  it("refuses a matching digest that belongs to a different repository", async () => {
    const digest = `sha256:${"f".repeat(64)}`;
    const runtime = await fakeRuntime({
      [`aidd/other@${digest}`]: { Id: PROXY_ID, RepoDigests: [`docker.io/aidd/proxy@${digest}`] },
    });

    const checks = await checkImagePins(runtime, [{ role: "proxy", ref: `aidd/other@${digest}` }]);

    expect(checks[0]).toMatchObject({ ok: false, problem: "no local repository digest matches the pinned reference" });
  });

  it("extracts the digest from either reference form", () => {
    expect(digestOf(RUNNER_ID)).toBe(RUNNER_ID);
    expect(digestOf(PULLED_REF)).toBe(`sha256:${"c".repeat(64)}`);
  });
});

describe("controller verify-images", () => {
  function configWith(runtime: string, runnerImage: string, proxyImage: string): ControllerConfig {
    return { containerRuntime: runtime, runnerImage, proxyImage, dataDirectory: join(runtime, "..", "data") } as unknown as ControllerConfig;
  }

  async function run(config: ControllerConfig) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["verify-images"], {
      load: async () => config,
      compose: () => ({ controller: {} as never, repositoryConfigs: fixedRepositoryConfigs(["owner/repo"]), pullRequestPolicy: {} as never, stateDirectory: config.dataDirectory }),
      stdout: { write: (chunk: string) => { stdout.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
      stderr: { write: (chunk: string) => { stderr.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
    });
    return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
  }

  it("exits 0 when both pinned images match their digests", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);

    const result = await run(configWith(runtime, RUNNER_ID, PULLED_REF));

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toHaveLength(2);
  });

  it("exits 1 and names the failing image when a digest is fabricated", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);

    const result = await run(configWith(runtime, RUNNER_ID, `proxy@sha256:${"9".repeat(64)}`));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("proxy image");
    expect(JSON.parse(result.stdout).map((check: { ok: boolean }) => check.ok)).toEqual([true, false]);
  });
});

describe("dispatch image gate", () => {
  it("refuses a tick before any container starts when a pinned image is missing", async () => {
    const runtime = await fakeRuntime(STANDARD_TABLE);
    const directory = join(runtime, "..", "data");
    const calls: string[] = [];
    const stderr: string[] = [];
    const config = {
      repositories: ["owner/repo"],
      controllerGithubToken: "controller-token",
      runnerGithubToken: "runner-token",
      runnerGithubTokenExpiresAt: "2099-01-01T00:00:00Z",
      runnerModelToken: "model-token",
      runnerModelAuthMode: "oauth",
      runnerImage: FABRICATED,
      repositoryWorkspaces: { "owner/repo": join(directory, "source") },
      repositoryModelDataPolicies: { "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" } },
      dataDirectory: directory,
      egress: "allowlist",
      egressAllowlist: { deps: [], agent: [], publish: [] },
      proxyImage: PROXY_ID,
      containerRuntime: runtime,
      containerCpus: 2,
      containerMemory: "1g",
      containerPidsLimit: 64,
      workspaceSize: "2g",
      tmpSize: "512m",
      outputSize: "768m",
      maxArtifactBytes: 64 * 1024 * 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      maxArtifactFiles: 2000,
      ingestTimeoutSeconds: 120,
      limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    } as unknown as ControllerConfig;

    const exitCode = await runCli(["tick"], {
      load: async () => config,
      compose: () => ({
        controller: { reconcile: async () => undefined, retry: async () => undefined, tick: async () => { calls.push("tick"); } } as never,
        repositoryConfigs: fixedRepositoryConfigs(["owner/repo"]),
        pullRequestPolicy: { assertPullRequestRequired: async () => { calls.push("protect"); } },
        stateDirectory: join(directory, "production", "runs"),
      }),
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
      stderr: { write: (chunk: string) => { stderr.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream,
    });

    expect(exitCode).toBe(1);
    expect(stderr.join("")).toContain(`Production dispatch refused: runner image ${FABRICATED}: not present locally`);
    expect(calls).toEqual([]);
  });
});

