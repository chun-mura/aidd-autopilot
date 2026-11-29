import { parseDockerSize } from "./docker-size.js";
import { DEFAULT_PROXY_LIMITS } from "./egress-proxy.js";
import { runDocker, type DockerOptions } from "./run-resources.js";
import { HOLDER_LIMITS, HOLDERS_PER_RUN } from "./staged-runner.js";

/** CPUs and memory available to containers: the Docker daemon's view, which on macOS is its VM, not the Mac. */
export interface HostResources {
  cpus: number;
  memoryBytes: number;
}

/**
 * The most one run can use at once: one stage container, that stage's egress proxy, and the run's two
 * volume holders. Stages run one after another, so only one stage container counts.
 */
export function runResourceDemand(stage: { cpus: number; memory: string }): HostResources {
  return {
    cpus: stage.cpus + Number(DEFAULT_PROXY_LIMITS.cpus) + HOLDERS_PER_RUN * Number(HOLDER_LIMITS.cpus),
    memoryBytes: bytesOf(stage.memory) + bytesOf(DEFAULT_PROXY_LIMITS.memory) + HOLDERS_PER_RUN * bytesOf(HOLDER_LIMITS.memory),
  };
}

/** Reads `NCPU` and `MemTotal` from `docker info`. Fails when the daemon does not answer with both. */
export async function readDockerHostResources(options: DockerOptions = {}): Promise<HostResources> {
  const result = await runDocker(options, ["info", "--format", "{{.NCPU}} {{.MemTotal}}"]);
  const match = /^(\d+) (\d+)$/.exec(result.stdout.trim());
  if (result.exitCode !== 0 || match === null) {
    throw new Error(`Cannot read the Docker host's CPUs and memory from docker info${result.stderr.trim().length > 0 ? `: ${result.stderr.trim()}` : ""}`);
  }
  return { cpus: Number(match[1]), memoryBytes: Number(match[2]) };
}

function bytesOf(size: string): number {
  const parsed = parseDockerSize(size);
  if (parsed === undefined) throw new Error(`Invalid Docker size: ${size}`);
  return parsed.bytes;
}
