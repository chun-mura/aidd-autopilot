import type { CommandResult, CommandRunner } from "./docker-launcher.js";
import { dockerHostEnvironment, ExecFileCommandRunner } from "./docker-launcher.js";

export type { CommandInvocation, CommandResult, CommandRunner } from "./docker-launcher.js";

export const RUN_ID_LABEL = "dev.aidd-autopilot.run-id";
export const RUN_STAGES = ["seed", "deps", "agent", "ingest", "publish"] as const;
export type RunStage = (typeof RUN_STAGES)[number];

export interface DockerOptions {
  commandRunner?: CommandRunner;
  runtime?: string;
  environment?: NodeJS.ProcessEnv;
}

export interface RunResourceNames {
  readonly network: string;
  readonly proxy: string;
  readonly workspaceVolume: string;
  readonly outputVolume: string;
  stageContainer(stage: RunStage): string;
}

export interface RunLeftovers {
  containers: number;
  volumes: number;
  networks: number;
}

// Docker object names must start alphanumeric. The length cap keeps the
// derived names (aap-<id>-workspace and similar) within Docker's limits.
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

export function runResourceNames(runId: string): RunResourceNames {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error("Invalid run id");
  const prefix = `aap-${runId}`;
  return {
    network: `${prefix}-net`,
    proxy: `${prefix}-proxy`,
    workspaceVolume: `${prefix}-workspace`,
    outputVolume: `${prefix}-output`,
    stageContainer(stage: RunStage): string {
      if (!RUN_STAGES.includes(stage)) throw new Error("Unknown run stage");
      return `${prefix}-${stage}`;
    },
  };
}

/**
 * Removes every container, volume and network labeled with the run id.
 * Containers go first because a network with an attached container cannot
 * be removed. The returned counts are taken from a fresh listing after
 * removal, so a removal that failed shows up as a non-zero count instead of
 * being reported as done.
 */
export async function teardownRun(runId: string, options: DockerOptions = {}): Promise<RunLeftovers> {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error("Invalid run id");
  const filter = `label=${RUN_ID_LABEL}=${runId}`;

  const containers = await listIds(options, ["ps", "-aq", "--filter", filter], "containers");
  if (containers.length > 0) await runDocker(options, ["rm", "-f", ...containers]);

  const volumes = await listIds(options, ["volume", "ls", "-q", "--filter", filter], "volumes");
  if (volumes.length > 0) await runDocker(options, ["volume", "rm", ...volumes]);

  const networks = await listIds(options, ["network", "ls", "-q", "--filter", filter], "networks");
  if (networks.length > 0) await runDocker(options, ["network", "rm", ...networks]);

  return {
    containers: (await listIds(options, ["ps", "-aq", "--filter", filter], "containers")).length,
    volumes: (await listIds(options, ["volume", "ls", "-q", "--filter", filter], "volumes")).length,
    networks: (await listIds(options, ["network", "ls", "-q", "--filter", filter], "networks")).length,
  };
}

export function runDocker(options: DockerOptions, arguments_: readonly string[]): Promise<CommandResult> {
  return (options.commandRunner ?? new ExecFileCommandRunner()).run({
    command: options.runtime ?? "docker",
    arguments: arguments_,
    environment: dockerHostEnvironment(options.environment ?? process.env),
  });
}

async function listIds(options: DockerOptions, arguments_: readonly string[], kind: string): Promise<string[]> {
  const result = await runDocker(options, arguments_);
  // A failed listing must not read as "nothing left": that would let a
  // teardown report success it did not verify.
  if (result.exitCode !== 0) throw new Error(`Failed to list run ${kind}`);
  return result.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}
