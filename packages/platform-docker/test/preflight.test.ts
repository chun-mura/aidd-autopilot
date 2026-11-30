import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerPreflightRunner, type CommandInvocation, type CommandResult, type CommandRunner } from "../src/index.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const BASE_SHA = "c".repeat(40);

async function prepared(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-preflight-"));
  directories.push(directory);
  await mkdir(join(directory, "input"));
  const bundle = Buffer.from("bundle bytes");
  await writeFile(join(directory, "input", "base.bundle"), bundle);
  await writeFile(join(directory, "base.json"), JSON.stringify({
    schema_version: 1, repository: "acme/widgets", base_sha: BASE_SHA, bundle_sha256: createHash("sha256").update(bundle).digest("hex"),
  }));
  return directory;
}

class ScriptedRunner implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];
  constructor(private readonly onRun: (invocation: CommandInvocation) => Promise<CommandResult> = async () => ({ exitCode: 0, stdout: "", stderr: "" })) {}
  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    if (invocation.arguments[0] === "run") return this.onRun(invocation);
    if (invocation.arguments[0] === "inspect") return { exitCode: 0, stdout: JSON.stringify({ NetworkMode: "none", ReadonlyRootfs: true, Binds: ["x"] }), stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  }
}

const runner = (commandRunner: CommandRunner) => new DockerPreflightRunner({
  image: `runner@sha256:${"a".repeat(64)}`,
  runtime: "/usr/bin/docker",
  limits: { cpus: 2, memory: "1g", pidsLimit: 64, workspaceSize: "2g", tmpSize: "512m" },
  commandRunner,
  environment: { PATH: "/usr/bin", SECRET_TOKEN: "do-not-pass" },
});

describe("DockerPreflightRunner", () => {
  it("starts one network-less, secret-less, read-only container on the base commit with the stage limits and the fire's label", async () => {
    const directory = await prepared();
    const commandRunner = new ScriptedRunner();

    const result = await runner(commandRunner).run({
      fireId: "fire-1", repository: "acme/widgets", preparedDirectory: directory, commands: ["sh scripts/check.sh", "true"], timeoutSeconds: 60, limitsPath: join(directory, "limits.json"),
    });

    expect(result).toEqual({ exitCode: 0, timedOut: false, stderrTail: "" });
    const run = commandRunner.invocations.find((invocation) => invocation.arguments[0] === "run")!;
    const argv = run.arguments.join(" ");
    for (const expected of [
      "--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--user 10001:10001",
      "--cpus 2", "--memory 1g", "--memory-swap 1g", "--pids-limit 64", "--label dev.aidd-autopilot.run-id=fire-1",
      "--label dev.aidd-autopilot.stage=preflight", `type=bind,source=${join(directory, "input")},target=/run/aidd-input,readonly`,
    ]) expect(argv).toContain(expected);
    expect(run.arguments.slice(-4)).toEqual(["sh", BASE_SHA, "sh scripts/check.sh", "true"]);
    // Only PATH and HOME go into the container; nothing from the host environment and nothing on stdin.
    expect(run.arguments.filter((argument, index) => run.arguments[index - 1] === "-e")).toEqual(["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/workflow"]);
    expect(argv).not.toContain("do-not-pass");
    expect(run.input).toBeUndefined();
    expect(commandRunner.invocations.map((invocation) => invocation.arguments[0])).toEqual(["run", "inspect", "rm"]);
    expect(JSON.parse(await readFile(join(directory, "limits.json"), "utf8"))).toMatchObject({
      fire_id: "fire-1", exit_code: 0, timed_out: false, host_config: { NetworkMode: "none", ReadonlyRootfs: true },
    });
  });

  it("reports a non-zero exit with the stderr tail", async () => {
    const directory = await prepared();
    const result = await runner(new ScriptedRunner(async () => ({ exitCode: 3, stdout: "ignored", stderr: "not flaky\n" }))).run({
      fireId: "fire-1", repository: "acme/widgets", preparedDirectory: directory, commands: ["false"], timeoutSeconds: 60, limitsPath: join(directory, "limits.json"),
    });
    expect(result).toEqual({ exitCode: 3, timedOut: false, stderrTail: "not flaky\n" });
  });

  it("kills the container at the timeout and reports it", async () => {
    const directory = await prepared();
    let release: (() => void) | undefined;
    const commandRunner = new ScriptedRunner(() => new Promise((resolve) => { release = () => resolve({ exitCode: 137, stdout: "", stderr: "" }); }));
    const originalRun = commandRunner.run.bind(commandRunner);
    commandRunner.run = async (invocation) => {
      if (invocation.arguments[0] === "kill") release?.();
      return originalRun(invocation);
    };

    const result = await runner(commandRunner).run({
      fireId: "fire-1", repository: "acme/widgets", preparedDirectory: directory, commands: ["sleep 600"], timeoutSeconds: 0.01, limitsPath: join(directory, "limits.json"),
    });

    expect(result.timedOut).toBe(true);
    expect(commandRunner.invocations.some((invocation) => invocation.arguments.join(" ") === "kill aap-fire-1-preflight")).toBe(true);
  });

  it("refuses a prepared base whose bundle does not match its digest", async () => {
    const directory = await prepared();
    await writeFile(join(directory, "input", "base.bundle"), "tampered");
    await expect(runner(new ScriptedRunner()).run({
      fireId: "fire-1", repository: "acme/widgets", preparedDirectory: directory, commands: ["true"], timeoutSeconds: 60, limitsPath: join(directory, "limits.json"),
    })).rejects.toThrow("digest");
  });

  it("cleanup fails while a labeled resource remains", async () => {
    const leftover = new ScriptedRunner();
    leftover.run = async (invocation) => {
      leftover.invocations.push(invocation);
      return { exitCode: 0, stdout: invocation.arguments[0] === "ps" ? "abc\n" : "", stderr: "" };
    };
    await expect(runner(leftover).cleanup("fire-1")).rejects.toThrow("remain");
    await expect(runner(new ScriptedRunner()).cleanup("fire-1")).resolves.toBeUndefined();
  });
});
