import { describe, expect, it } from "vitest";
import type { CommandInvocation, CommandResult, CommandRunner } from "../src/command-runner.js";
import { readDockerHostResources, runResourceDemand } from "../src/host-capacity.js";

const MIB = 1024 * 1024;

class FixedRunner implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];
  constructor(private readonly result: CommandResult) {}
  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    return this.result;
  }
}

describe("runResourceDemand", () => {
  it("adds the stage limits to the proxy and the two volume holders", () => {
    expect(runResourceDemand({ cpus: 2, memory: "4g" })).toEqual({
      cpus: 2 + 1 + 0.2,
      memoryBytes: 4096 * MIB + 256 * MIB + 2 * 64 * MIB,
    });
  });
});

describe("readDockerHostResources", () => {
  it("reads NCPU and MemTotal from docker info", async () => {
    const runner = new FixedRunner({ exitCode: 0, stdout: "8 16777216000\n", stderr: "" });

    await expect(readDockerHostResources({ commandRunner: runner, runtime: "/usr/local/bin/docker" })).resolves.toEqual({ cpus: 8, memoryBytes: 16777216000 });
    expect(runner.invocations[0]).toMatchObject({ command: "/usr/local/bin/docker", arguments: ["info", "--format", "{{.NCPU}} {{.MemTotal}}"] });
  });

  it("fails when the daemon does not answer", async () => {
    const runner = new FixedRunner({ exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" });

    await expect(readDockerHostResources({ commandRunner: runner })).rejects.toThrow("Cannot connect to the Docker daemon");
  });
});
