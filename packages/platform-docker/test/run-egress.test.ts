import { describe, expect, it } from "vitest";
import { RunEgress } from "../src/egress-proxy.js";
import type { CommandInvocation, CommandResult, CommandRunner } from "../src/run-resources.js";

const RUN = "run-1";
const NETWORK = "aap-run-1-net";
const PROXY = "aap-run-1-proxy";
const OK: CommandResult = { exitCode: 0, stdout: "", stderr: "" };
const FAIL: CommandResult = { exitCode: 1, stdout: "", stderr: "no such object" };
const RUNNING: CommandResult = { exitCode: 0, stdout: "running 0\n", stderr: "" };

function egress(commands: FakeCommandRunner, overrides: Partial<ConstructorParameters<typeof RunEgress>[0]> = {}) {
  return new RunEgress({
    commandRunner: commands,
    image: "aidd-autopilot-proxy@sha256:def",
    readinessTimeoutMs: 0,
    readinessIntervalMs: 0,
    sleep: async () => undefined,
    ...overrides,
  });
}

describe("RunEgress.ensureNetwork", () => {
  it("creates a labeled internal network named for the run when none exists", async () => {
    const commands = new FakeCommandRunner([FAIL, OK]);

    const name = await egress(commands).ensureNetwork(RUN);

    expect(name).toBe(NETWORK);
    expect(commands.invocations[1]?.arguments).toEqual([
      "network", "create", "--internal", "--label", `dev.aidd-autopilot.run-id=${RUN}`, NETWORK,
    ]);
  });

  it("reuses an existing internal network without creating another", async () => {
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "true\n", stderr: "" }]);

    await egress(commands).ensureNetwork(RUN);

    expect(commands.invocations.map(({ arguments: args }) => args[1])).toEqual(["inspect"]);
  });

  it("fails closed when a network with the run name is not internal", async () => {
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "false\n", stderr: "" }]);

    await expect(egress(commands).ensureNetwork(RUN)).rejects.toThrow("not internal");
    expect(commands.invocations).toHaveLength(1);
  });

  it("rejects an unsafe run id before running any command", async () => {
    const commands = new FakeCommandRunner([]);

    await expect(egress(commands).ensureNetwork("../escape")).rejects.toThrow("Invalid run id");
    expect(commands.invocations).toHaveLength(0);
  });
});

describe("RunEgress.startProxy", () => {
  it("starts a hardened per-run proxy and connects it to the run network", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, OK]);

    const started = await egress(commands).startProxy(RUN, "deps", ["registry.npmjs.org", "pypi.org"]);

    expect(started).toEqual({ networkName: NETWORK, proxyUrl: `http://${PROXY}:3128` });
    expect(commands.invocations.map(({ arguments: args }) => args[0])).toEqual(["rm", "run", "network", "exec"]);
    expect(commands.invocations[0]?.arguments).toEqual(["rm", "-f", PROXY]);
    expect(commands.invocations[1]?.arguments).toEqual([
      "run", "-d",
      "--name", PROXY,
      "--label", `dev.aidd-autopilot.run-id=${RUN}`,
      "--label", "dev.aidd-autopilot.stage=deps",
      "--memory", "256m",
      "--cpus", "1",
      "--pids-limit", "128",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m",
      "--tmpfs", "/var/spool/squid:rw,noexec,nosuid,size=16m",
      "--tmpfs", "/var/log/squid:rw,noexec,nosuid,size=16m",
      "--tmpfs", "/run:rw,noexec,nosuid,size=4m",
      "-e", "AP_EGRESS_DOMAINS=pypi.org registry.npmjs.org",
      "aidd-autopilot-proxy@sha256:def",
    ]);
    expect(commands.invocations[2]?.arguments).toEqual(["network", "connect", NETWORK, PROXY]);
    expect(commands.invocations[3]?.arguments).toEqual([
      "exec", PROXY, "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3128",
    ]);
  });

  it("never publishes a port, runs privileged, or attaches the proxy to the run network at create time", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, OK]);

    await egress(commands).startProxy(RUN, "agent", ["api.anthropic.com"]);

    const run = commands.invocations[1]?.arguments ?? [];
    expect(run).not.toContain("--privileged");
    expect(run).not.toContain("-p");
    expect(run).not.toContain("--publish");
    expect(run).not.toContain("--network");
    expect(run).not.toContain("--user");
  });

  it("normalizes domain case and removes duplicates before writing the allowlist", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, OK]);

    await egress(commands).startProxy(RUN, "publish", ["GitHub.com", "github.com", "api.github.com"]);

    expect(commands.invocations[1]?.arguments).toContain("AP_EGRESS_DOMAINS=api.github.com github.com");
  });

  it("passes a leading wildcard label through for the squid generator to strip", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, OK]);

    await egress(commands).startProxy(RUN, "deps", ["*.npmjs.org"]);

    expect(commands.invocations[1]?.arguments).toContain("AP_EGRESS_DOMAINS=*.npmjs.org");
  });

  it.each([
    ["an empty allowlist", []],
    ["an IPv4 literal", ["169.254.169.254"]],
    ["a decimal host", ["16843009"]],
    ["a name with a port", ["example.com:443"]],
    ["a name with a space", ["example.com evil.com"]],
    ["a name with a newline", ["example.com\nhttp_access allow all"]],
    ["a bare label", ["localhost"]],
  ])("rejects %s before running any command", async (_label, domains) => {
    const commands = new FakeCommandRunner([]);

    await expect(egress(commands).startProxy(RUN, "deps", domains)).rejects.toThrow();
    expect(commands.invocations).toHaveLength(0);
  });

  it("waits for squid to accept connections before returning", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, FAIL, RUNNING, FAIL, RUNNING, OK]);

    await egress(commands, { readinessTimeoutMs: 60_000 }).startProxy(RUN, "agent", ["api.anthropic.com"]);

    expect(commands.invocations.filter(({ arguments: args }) => args[0] === "exec")).toHaveLength(3);
    expect(commands.invocations[4]?.arguments).toEqual(["inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", PROXY]);
  });

  it("fails at once with the exit code when the proxy exits during startup, instead of waiting out the timeout", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, FAIL, { exitCode: 0, stdout: "exited 1\n", stderr: "" }]);

    await expect(egress(commands, { readinessTimeoutMs: 60_000 }).startProxy(RUN, "publish", ["github.com"]))
      .rejects.toThrow("Egress proxy exited during startup (exit 1)");
    expect(commands.invocations.filter(({ arguments: args }) => args[0] === "exec")).toHaveLength(1);
  });

  it("fails at once when the proxy container is gone during startup", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, FAIL, FAIL]);

    await expect(egress(commands, { readinessTimeoutMs: 60_000 }).startProxy(RUN, "publish", ["github.com"]))
      .rejects.toThrow("Egress proxy is no longer present during startup");
  });

  it("fails with a bounded timeout when squid never accepts connections", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, FAIL, RUNNING]);

    await expect(egress(commands).startProxy(RUN, "agent", ["api.anthropic.com"]))
      .rejects.toThrow("did not become ready");
  });

  it("applies configured resource limits", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, OK]);

    await egress(commands, { limits: { memory: "128m", cpus: "0.5", pidsLimit: 64 } })
      .startProxy(RUN, "seed", ["example.com"]);

    const run = commands.invocations[1]?.arguments ?? [];
    expect(run).toEqual(expect.arrayContaining(["--memory", "128m", "--cpus", "0.5", "--pids-limit", "64"]));
  });

  it("runs every command through the command runner with a minimal Docker environment", async () => {
    const commands = new FakeCommandRunner([OK, OK, OK, OK]);

    await egress(commands, {
      environment: { PATH: "/usr/bin:/bin", DOCKER_HOST: "unix:///docker.sock", SECRET: "must-not-leak" },
    }).startProxy(RUN, "deps", ["example.com"]);

    expect(commands.invocations.every((invocation) => invocation.environment?.SECRET === undefined)).toBe(true);
    expect(commands.invocations[0]?.environment).toEqual({
      PATH: "/usr/bin:/bin",
      DOCKER_HOST: "unix:///docker.sock",
    });
  });
});

describe("RunEgress.stopProxy", () => {
  it("removes only the proxy container of the run", async () => {
    const commands = new FakeCommandRunner([OK]);

    await egress(commands).stopProxy(RUN);

    expect(commands.invocations.map(({ arguments: args }) => args)).toEqual([["rm", "-f", PROXY]]);
  });
});

describe("RunEgress.readAccessLog", () => {
  it("returns the proxy's stdout log, read from the run's proxy container", async () => {
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "1.000 TCP_DENIED/403 evil.example:443\n", stderr: "warning" }]);

    const log = await egress(commands).readAccessLog(RUN);

    expect(log).toEqual({ exitCode: 0, stdout: "1.000 TCP_DENIED/403 evil.example:443\n" });
    expect(commands.invocations.map(({ arguments: args }) => args)).toEqual([["logs", PROXY]]);
  });

  it("returns a non-zero exit with the output it has, so the caller can keep a capped read", async () => {
    const commands = new FakeCommandRunner([{ exitCode: 1, stdout: "1.000 TCP_DENIED/403 evil.example:443\n", stderr: "" }]);

    const log = await egress(commands).readAccessLog(RUN);

    expect(log).toEqual({ exitCode: 1, stdout: "1.000 TCP_DENIED/403 evil.example:443\n" });
  });
});

class FakeCommandRunner implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];

  constructor(private readonly results: CommandResult[] = []) {}

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    return this.results.shift() ?? OK;
  }
}
