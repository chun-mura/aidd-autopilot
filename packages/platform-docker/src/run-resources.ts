import { createHash } from "node:crypto";
import { dockerHostEnvironment, ExecFileCommandRunner, type CommandResult, type CommandRunner } from "./command-runner.js";

export type { CommandInvocation, CommandResult, CommandRunner } from "./command-runner.js";

export const RUN_ID_LABEL = "dev.aidd-autopilot.run-id";
export const STAGE_LABEL = "dev.aidd-autopilot.stage";
export const RUN_STAGES = ["seed", "deps", "agent", "ingest", "publish"] as const;
export type RunStage = (typeof RUN_STAGES)[number];

export interface DockerOptions {
  commandRunner?: CommandRunner;
  runtime?: string;
  /** argv[0] for the runtime. Unset keeps the command name, which is what plain docker expects. */
  runtimeArgv0?: string | undefined;
  environment?: NodeJS.ProcessEnv;
}

export interface RunResourceNames {
  readonly network: string;
  readonly proxy: string;
  /** Idle containers that hold each shared tmpfs volume. Stages attach to them with --volumes-from. */
  readonly workspaceHolder: string;
  readonly outputHolder: string;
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

/**
 * Maps a contract run id to the id used for Docker objects. A contract id that already fits the
 * Docker naming rules is used as is; any other id is replaced by a digest, so the mapping is
 * deterministic and no caller-controlled text reaches a container or volume name.
 */
export function resourceRunId(runId: string): string {
  if (RUN_ID_PATTERN.test(runId)) return runId;
  return `r${createHash("sha256").update(runId).digest("hex").slice(0, 32)}`;
}

export function runResourceNames(runId: string): RunResourceNames {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error("Invalid run id");
  const prefix = `aap-${runId}`;
  return {
    network: `${prefix}-net`,
    proxy: `${prefix}-proxy`,
    workspaceHolder: `${prefix}-workspace-holder`,
    outputHolder: `${prefix}-output-holder`,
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

  // Removal results are not checked here: the fresh listing below is what counts as evidence.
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

export function runDocker(options: DockerOptions, arguments_: readonly string[], input?: string): Promise<CommandResult> {
  return (options.commandRunner ?? new ExecFileCommandRunner()).run({
    command: options.runtime ?? "docker",
    argv0: options.runtimeArgv0,
    arguments: arguments_,
    environment: dockerHostEnvironment(options.environment ?? process.env),
    ...(input === undefined ? {} : { input }),
  });
}

/**
 * Removes only the containers of one run, forcibly, and leaves volumes and networks for the run's own
 * teardown. Used by an emergency stop that cannot take the tick lock: it ends the in-flight stages now,
 * and the process that owns the run finalizes it. Idempotent: a run with no containers is a no-op.
 */
export async function removeRunContainers(runId: string, options: DockerOptions = {}): Promise<void> {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error("Invalid run id");
  const containers = await listIds(options, ["ps", "-aq", "--filter", `label=${RUN_ID_LABEL}=${runId}`], "containers");
  if (containers.length > 0) await runDocker(options, ["rm", "-f", ...containers]);
}

/** Counts containers, volumes and networks that carry any run-id label. Resume is refused while this is not zero. */
export async function countLabeledRunResources(options: DockerOptions = {}): Promise<number> {
  const filter = `label=${RUN_ID_LABEL}`;
  const containers = await listIds(options, ["ps", "-aq", "--filter", filter], "containers");
  const volumes = await listIds(options, ["volume", "ls", "-q", "--filter", filter], "volumes");
  const networks = await listIds(options, ["network", "ls", "-q", "--filter", filter], "networks");
  return containers.length + volumes.length + networks.length;
}

async function listIds(options: DockerOptions, arguments_: readonly string[], kind: string): Promise<string[]> {
  const result = await runDocker(options, arguments_);
  // A failed listing must not read as "nothing left": that would let a
  // teardown report success it did not verify.
  if (result.exitCode !== 0) throw new Error(`Failed to list run ${kind}`);
  return result.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}
