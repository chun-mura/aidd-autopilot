import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  RUN_ID_LABEL,
  runDocker,
  runResourceNames,
  teardownRun,
  type CommandResult,
  type DockerOptions,
  type RunLeftovers,
} from "../../../packages/platform-docker/src/run-resources.js";

// Shared helpers for the real-Docker boundary tests. Every object these tests create carries the
// run-id label and a `w5-` run id prefix, so afterAll can remove and count them by label.

export const DOCKER_ENABLED = process.env.AIDD_DOCKER_TESTS === "1";
export const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const RUNNER_IMAGE = "aidd-autopilot-runner:latest";
export const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
export const ZERO: RunLeftovers = { containers: 0, volumes: 0, networks: 0 };

export const RUNTIME = DOCKER_ENABLED
  ? execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim()
  : "docker";

export function testRunId(label: string): string {
  return `w5-${label}-${randomBytes(4).toString("hex")}`;
}

/** A fake secret in the form the spec requires. It is never a real credential. */
export function fakeSecret(): string {
  return `AIDD_FAKE_SECRET_${randomBytes(12).toString("hex")}`;
}

export function dockerOptions(): DockerOptions {
  return { runtime: RUNTIME };
}

export function docker(arguments_: readonly string[], input?: string): Promise<CommandResult> {
  return runDocker(dockerOptions(), arguments_, input);
}

/** Runs docker and fails the test with stderr when the exit code is not zero. */
export async function dockerOk(arguments_: readonly string[], input?: string): Promise<string> {
  const result = await docker(arguments_, input);
  const { expect } = await import("vitest");
  expect(result.exitCode, `docker ${arguments_.join(" ")}\n${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

export async function labeledIds(runId: string, kind: "containers" | "volumes" | "networks"): Promise<string[]> {
  const filter = `label=${RUN_ID_LABEL}=${runId}`;
  const args = kind === "containers"
    ? ["ps", "-aq", "--filter", filter]
    : [kind === "volumes" ? "volume" : "network", "ls", "-q", "--filter", filter];
  const out = await dockerOk(args);
  return out.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

export async function countLabeled(runId: string): Promise<RunLeftovers> {
  return {
    containers: (await labeledIds(runId, "containers")).length,
    volumes: (await labeledIds(runId, "volumes")).length,
    networks: (await labeledIds(runId, "networks")).length,
  };
}

/** Creates a labeled, internal network with the run's name. */
export async function createRunNetwork(runId: string, internal = true): Promise<string> {
  const name = runResourceNames(runId).network;
  await dockerOk([
    "network", "create", "--driver", "bridge",
    ...(internal ? ["--internal"] : []),
    "--label", `${RUN_ID_LABEL}=${runId}`,
    name,
  ]);
  return name;
}

export async function createRunVolume(runId: string, volume: string, sizeMiB: number): Promise<string> {
  const name = `${runResourceNames(runId).workspaceVolume}-${volume}`;
  await dockerOk([
    "volume", "create",
    "--label", `${RUN_ID_LABEL}=${runId}`,
    "--driver", "local",
    "--opt", "type=tmpfs",
    "--opt", "device=tmpfs",
    // Owned by the workflow uid, as the staged runner creates the workspace volume.
    "--opt", `o=size=${sizeMiB}m,uid=10001,gid=10001,mode=0755`,
    name,
  ]);
  return name;
}

/**
 * Runs a short-lived probe container with the boundary defaults the runner uses: read-only root,
 * all capabilities dropped, no new privileges, and the run's network. The probe's exit code and
 * output are returned; no test treats "no output" as evidence of denial.
 */
export async function probe(
  runId: string,
  script: string,
  options: { image?: string; network?: string | null; extra?: string[]; env?: Record<string, string> } = {},
): Promise<CommandResult> {
  const network = options.network === undefined ? runResourceNames(runId).network : options.network;
  const envArguments = Object.entries(options.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  return docker([
    "run", "--rm",
    "--label", `${RUN_ID_LABEL}=${runId}`,
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--network", network ?? "none",
    "--tmpfs", "/tmp:rw,size=16m,mode=1777",
    ...envArguments,
    ...(options.extra ?? []),
    "--entrypoint", "sh",
    options.image ?? RUNNER_IMAGE,
    "-c", script,
  ]);
}

/** Removes everything labeled with the run id and asserts that nothing is left. */
export async function expectNothingLeft(runId: string): Promise<void> {
  const left = await teardownRun(runId, dockerOptions());
  const { expect } = await import("vitest");
  expect(left).toEqual(ZERO);
}
