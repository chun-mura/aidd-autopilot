import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AutomationPreflight, PreflightOutcome } from "@aidd-autopilot/core";
import type { DockerPreflightRunner } from "@aidd-autopilot/platform-docker";
import { sanitizeOutputTail } from "@aidd-autopilot/workflow-aidd";

/** What the controller keeps of a preflight's stderr: sanitized like the harness verification output, then 1 KiB. */
const OUTPUT_TAIL_BYTES = 1024;

/**
 * A fire's preflight on the host side: the fixed copy of the base branch is written the way a run's is (the
 * source workspace is only read), the container runs on it, and the copy is removed with the container. The
 * HostConfig record goes to the fire's own artifact directory.
 */
export class ContainerAutomationPreflight implements AutomationPreflight {
  constructor(private readonly options: {
    runner: Pick<DockerPreflightRunner, "run" | "cleanup">;
    prepareBase: (input: { repository: string; fireId: string; baseBranch: string }) => Promise<unknown>;
    workspacePath: (fireId: string) => string;
    artifactRoot: string;
  }) {}

  async prepare(input: { fire_id: string; repository: string; base_branch: string }): Promise<void> {
    await this.options.prepareBase({ repository: input.repository, fireId: input.fire_id, baseBranch: input.base_branch });
  }

  async run(input: { fire_id: string; repository: string; commands: string[]; timeout_seconds: number }): Promise<PreflightOutcome> {
    const artifactDirectory = join(this.options.artifactRoot, input.fire_id);
    await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
    await chmod(artifactDirectory, 0o700);
    const result = await this.options.runner.run({
      fireId: input.fire_id,
      repository: input.repository,
      preparedDirectory: this.options.workspacePath(input.fire_id),
      commands: input.commands,
      timeoutSeconds: input.timeout_seconds,
      limitsPath: join(artifactDirectory, "limits.json"),
    });
    return { exit_code: result.exitCode, timed_out: result.timedOut, output_tail: boundedTail(result.stderrTail) };
  }

  async cleanup(fireId: string): Promise<void> {
    await this.options.runner.cleanup(fireId);
    await rm(this.options.workspacePath(fireId), { recursive: true, force: true });
  }
}

function boundedTail(stderr: string): string {
  const text = sanitizeOutputTail(Buffer.from(stderr, "utf8")).trim();
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= OUTPUT_TAIL_BYTES) return text;
  return bytes.subarray(bytes.length - OUTPUT_TAIL_BYTES).toString("utf8").replace(/^�+/, "");
}
