import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { dockerHostEnvironment, ExecFileCommandRunner, type CommandResult, type CommandRunner } from "./command-runner.js";
import { PREPARED_BUNDLE_FILE, PREPARED_INPUT_DIRECTORY, readPreparedBase } from "./prepared-base.js";
import { RUN_ID_LABEL, STAGE_LABEL, resourceRunId, runDocker, teardownRun, type DockerOptions } from "./run-resources.js";
import { WORKFLOW_UID } from "./staged-runner.js";

/**
 * The automation preflight: one short-lived container on the fixed copy of the base commit. It has no network
 * (`--network none`, so no proxy and no allowlist), receives no secret on stdin, in its environment, or in a
 * mount, runs as the workflow uid with a read-only root, no capabilities, `no-new-privileges`, and the stage
 * CPU, memory, and pids limits. Its only writable paths are size-limited tmpfs mounts. It carries the fire's
 * run label, so cleanup and an emergency stop find it like any stage container.
 */

const CONTAINER_INPUT = "/run/aidd-input";
const CONTAINER_WORKSPACE = "/workspace";
const CONTAINER_REPO = "/workspace/repo";
const CONTAINER_HOME = "/home/workflow";
const CONTAINER_PATH = "/usr/local/bin:/usr/bin:/bin";
const NOFILE_LIMIT = "nofile=1024:4096";
/** Bytes of stderr kept for the caller, which sanitizes and trims it further. */
const STDERR_TAIL_BYTES = 16 * 1024;

/** Checks out the base commit, then runs each command in its own shell; the first failure ends the container. */
const PREFLIGHT_SCRIPT = [
  "set -eu",
  `git init -q ${CONTAINER_REPO}`,
  `cd ${CONTAINER_REPO}`,
  `git -c core.hooksPath=/dev/null fetch -q --no-tags ${CONTAINER_INPUT}/${PREPARED_BUNDLE_FILE} refs/heads/aidd-base:refs/heads/aidd-base`,
  "git -c core.hooksPath=/dev/null checkout -q --detach \"$1\"",
  "shift",
  'for cmd in "$@"; do sh -c "$cmd"; done',
].join("\n");

export interface PreflightLimits {
  cpus: number;
  memory: string;
  pidsLimit: number;
  workspaceSize: string;
  tmpSize: string;
}

export interface DockerPreflightRunnerOptions {
  /** Runner image, pinned by digest. It has git and sh. */
  image: string;
  runtime: string;
  runtimeArgv0?: string | undefined;
  limits: PreflightLimits;
  commandRunner?: CommandRunner;
  environment?: NodeJS.ProcessEnv;
}

export interface PreflightRun {
  exitCode: number;
  timedOut: boolean;
  /** The last bytes of stderr, unsanitized. Never stdout. */
  stderrTail: string;
}

export class DockerPreflightRunner {
  private readonly commandRunner: CommandRunner;

  constructor(private readonly options: DockerPreflightRunnerOptions) {
    if (!isAbsolute(options.runtime)) throw new Error("Container runtime must be an absolute path");
    this.commandRunner = options.commandRunner ?? new ExecFileCommandRunner();
  }

  /**
   * Runs the commands on the prepared base (verified against its digest first) and writes the effective
   * HostConfig to `limitsPath`. The container is removed before this returns.
   */
  async run(input: {
    fireId: string;
    repository: string;
    preparedDirectory: string;
    commands: readonly string[];
    timeoutSeconds: number;
    limitsPath: string;
  }): Promise<PreflightRun> {
    const prepared = await readPreparedBase(input.preparedDirectory, input.repository);
    const resourceId = resourceRunId(input.fireId);
    const name = preflightContainerName(resourceId);
    const limits = this.options.limits;
    const inputDirectory = join(input.preparedDirectory, PREPARED_INPUT_DIRECTORY);
    if (inputDirectory.includes(",")) throw new Error("Docker bind mount paths must not contain commas");
    const argv = [
      "run",
      "--name", name,
      "--label", `${RUN_ID_LABEL}=${resourceId}`,
      "--label", `${STAGE_LABEL}=preflight`,
      "--init",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--cpus", String(limits.cpus),
      "--memory", limits.memory,
      "--memory-swap", limits.memory,
      "--pids-limit", String(limits.pidsLimit),
      "--ulimit", NOFILE_LIMIT,
      "--network", "none",
      "--user", `${WORKFLOW_UID}:${WORKFLOW_UID}`,
      "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=${limits.tmpSize}`,
      "--tmpfs", `${CONTAINER_HOME}:rw,nosuid,nodev,size=${limits.tmpSize},uid=${WORKFLOW_UID},gid=${WORKFLOW_UID},mode=0700`,
      "--tmpfs", `${CONTAINER_WORKSPACE}:rw,nosuid,nodev,size=${limits.workspaceSize},uid=${WORKFLOW_UID},gid=${WORKFLOW_UID},mode=0700`,
      "--mount", `type=bind,source=${inputDirectory},target=${CONTAINER_INPUT},readonly`,
      "-e", `PATH=${CONTAINER_PATH}`,
      "-e", `HOME=${CONTAINER_HOME}`,
      "--entrypoint", "/bin/sh",
      this.options.image,
      "-c", PREFLIGHT_SCRIPT, "sh", prepared.base_sha, ...input.commands,
    ];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.docker(["kill", name]);
    }, input.timeoutSeconds * 1000);
    let exited: CommandResult;
    try {
      exited = await this.commandRunner.run({
        command: this.options.runtime,
        argv0: this.options.runtimeArgv0,
        arguments: argv,
        environment: dockerHostEnvironment(this.options.environment ?? process.env),
      });
    } finally {
      clearTimeout(timer);
    }
    const hostConfig = await this.docker(["inspect", "--format", "{{json .HostConfig}}", name]);
    await this.docker(["rm", "-f", name]);
    await writeFile(input.limitsPath, `${JSON.stringify({
      schema_version: 1,
      fire_id: input.fireId,
      base_sha: prepared.base_sha,
      exit_code: exited.exitCode,
      timed_out: timedOut,
      host_config: hostConfig.exitCode === 0 ? pickHostConfig(hostConfig.stdout) : null,
    }, null, 2)}\n`, { mode: 0o600 });
    return { exitCode: exited.exitCode, timedOut, stderrTail: tail(exited.stderr) };
  }

  /** Removes every resource carrying the fire's label and throws when any is left. */
  async cleanup(fireId: string): Promise<void> {
    const leftovers = await teardownRun(resourceRunId(fireId), this.dockerOptions());
    if (leftovers.containers + leftovers.volumes + leftovers.networks > 0) throw new Error(`Preflight resources remain after cleanup: ${fireId}`);
  }

  private dockerOptions(): DockerOptions {
    return {
      commandRunner: this.commandRunner,
      runtime: this.options.runtime,
      runtimeArgv0: this.options.runtimeArgv0,
      ...(this.options.environment === undefined ? {} : { environment: this.options.environment }),
    };
  }

  private docker(arguments_: readonly string[]): Promise<CommandResult> {
    return runDocker(this.dockerOptions(), arguments_);
  }
}

export function preflightContainerName(resourceId: string): string {
  return `aap-${resourceId}-preflight`;
}

function tail(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= STDERR_TAIL_BYTES ? text : bytes.subarray(bytes.length - STDERR_TAIL_BYTES).toString("utf8");
}

/** The same HostConfig fields the stage records keep. Config.Env is never read. */
function pickHostConfig(json: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const keys = ["Memory", "MemorySwap", "NanoCpus", "PidsLimit", "ReadonlyRootfs", "CapDrop", "CapAdd", "SecurityOpt", "Tmpfs", "Ulimits", "NetworkMode", "Init"];
    return Object.fromEntries(keys.filter((key) => key in parsed).map((key) => [key, parsed[key]]));
  } catch {
    return null;
  }
}
