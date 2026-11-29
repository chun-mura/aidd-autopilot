import { describe, expect, it } from "vitest";
import {
  RUN_ID_LABEL,
  resourceRunId,
  runDocker,
  runResourceNames,
  teardownRun,
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
} from "../src/run-resources.js";

describe("resourceRunId", () => {
  it("keeps a contract run id that already fits Docker's naming rules", () => {
    expect(resourceRunId("11111111-2222-4333-8444-555555555555")).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("maps any other run id to a deterministic digest name with no caller text", () => {
    const mapped = resourceRunId("owner/repo: 1 $(rm -rf /)");

    expect(mapped).toMatch(/^r[0-9a-f]{32}$/);
    expect(resourceRunId("owner/repo: 1 $(rm -rf /)")).toBe(mapped);
    expect(runResourceNames(mapped).network).toBe(`aap-${mapped}-net`);
  });
});

describe("runResourceNames", () => {
  it("derives every per-run object name from the run id with the aap- prefix", () => {
    const names = runResourceNames("test-1a2b");

    expect(names.network).toBe("aap-test-1a2b-net");
    expect(names.proxy).toBe("aap-test-1a2b-proxy");
    expect(names.workspaceVolume).toBe("aap-test-1a2b-workspace");
    expect(names.outputVolume).toBe("aap-test-1a2b-output");
    expect(names.stageContainer("agent")).toBe("aap-test-1a2b-agent");
  });

  it("gives a distinct container name for each stage", () => {
    const names = runResourceNames("run-7");
    const stages = ["seed", "deps", "agent", "ingest", "publish"] as const;
    const containers = stages.map((stage) => names.stageContainer(stage));

    expect(new Set(containers).size).toBe(stages.length);
    expect(containers).toEqual([
      "aap-run-7-seed", "aap-run-7-deps", "aap-run-7-agent", "aap-run-7-ingest", "aap-run-7-publish",
    ]);
  });

  it("is deterministic", () => {
    const first = runResourceNames("run-7");
    const second = runResourceNames("run-7");
    expect([first.network, first.proxy, first.workspaceVolume, first.outputVolume])
      .toEqual([second.network, second.proxy, second.workspaceVolume, second.outputVolume]);
    expect(first.stageContainer("deps")).toBe(second.stageContainer("deps"));
  });

  it.each([
    ["an empty id", ""],
    ["a leading dash", "-run"],
    ["a slash", "run/1"],
    ["a space", "run 1"],
    ["a dot-dot traversal", "../run"],
    ["a comma that would break a Docker filter", "run,1"],
    ["an id longer than 48 characters", "a".repeat(49)],
  ])("rejects %s", (_label, runId) => {
    expect(() => runResourceNames(runId)).toThrow("Invalid run id");
  });

  it("uses the dev.aidd-autopilot.run-id label key", () => {
    expect(RUN_ID_LABEL).toBe("dev.aidd-autopilot.run-id");
  });
});

describe("runDocker", () => {
  it("passes the configured argv0 to the runtime and omits it when none is configured", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);

    await runDocker({ commandRunner: commands, runtime: "/opt/runtime/xbin/docker-tools", runtimeArgv0: "docker" }, ["ps"]);
    await runDocker({ commandRunner: commands, runtime: "/opt/runtime/xbin/docker-tools" }, ["ps"]);

    expect(commands.invocations.map(({ command, argv0 }) => [command, argv0])).toEqual([
      ["/opt/runtime/xbin/docker-tools", "docker"],
      ["/opt/runtime/xbin/docker-tools", undefined],
    ]);
  });
});

describe("teardownRun", () => {
  it("removes containers first, then volumes, then networks, and returns zero remaining after recount", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "c1\nc2\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "aap-run-x-workspace\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "n1\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);

    const remaining = await teardownRun("run-x", { commandRunner: commands });

    expect(remaining).toEqual({ containers: 0, volumes: 0, networks: 0 });
    expect(commands.invocations.map(({ arguments: args }) => args)).toEqual([
      ["ps", "-aq", "--filter", "label=dev.aidd-autopilot.run-id=run-x"],
      ["rm", "-f", "c1", "c2"],
      ["volume", "ls", "-q", "--filter", "label=dev.aidd-autopilot.run-id=run-x"],
      ["volume", "rm", "aap-run-x-workspace"],
      ["network", "ls", "-q", "--filter", "label=dev.aidd-autopilot.run-id=run-x"],
      ["network", "rm", "n1"],
      ["ps", "-aq", "--filter", "label=dev.aidd-autopilot.run-id=run-x"],
      ["volume", "ls", "-q", "--filter", "label=dev.aidd-autopilot.run-id=run-x"],
      ["network", "ls", "-q", "--filter", "label=dev.aidd-autopilot.run-id=run-x"],
    ]);
  });

  it("reports what is still present when removal did not succeed", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "v1\n", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "volume in use" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "v1\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);

    const remaining = await teardownRun("run-y", { commandRunner: commands });

    expect(remaining).toEqual({ containers: 0, volumes: 1, networks: 0 });
  });

  it("issues no removal commands when the run has no labeled objects", async () => {
    const commands = new FakeCommandRunner([]);

    const remaining = await teardownRun("run-z", { commandRunner: commands });

    expect(remaining).toEqual({ containers: 0, volumes: 0, networks: 0 });
    expect(commands.invocations.some(({ arguments: args }) => args[0] === "rm" || args[1] === "rm")).toBe(false);
  });

  it("runs every docker command through the command runner with a minimal environment", async () => {
    const commands = new FakeCommandRunner([]);

    await teardownRun("run-env", {
      commandRunner: commands,
      environment: { PATH: "/usr/bin:/bin", SECRET: "must-not-leak" },
    });

    expect(commands.invocations.length).toBeGreaterThan(0);
    expect(commands.invocations.every((invocation) => invocation.command === "docker")).toBe(true);
    expect(commands.invocations.every((invocation) => invocation.environment?.SECRET === undefined)).toBe(true);
  });
});

class FakeCommandRunner implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];

  constructor(private readonly results: CommandResult[] = []) {}

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    return this.results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
  }
}
