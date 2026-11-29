import { describe, expect, it } from "vitest";
import { isPermanentFailure } from "@aidd-autopilot/core";
import { ExecFileCommandRunner, RuntimeUnavailableError } from "../src/index.js";

describe("ExecFileCommandRunner", () => {
  it("maps a missing runtime binary to a permanent, distinct error instead of an exit code", async () => {
    const runner = new ExecFileCommandRunner();

    const error = await runner.run({ command: "/nonexistent/aidd-runtime", arguments: ["ps"] }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(RuntimeUnavailableError);
    expect(isPermanentFailure(error)).toBe(true);
  });

  it("delivers stdin to the child and reports its exit code", async () => {
    const runner = new ExecFileCommandRunner();

    const echoed = await runner.run({
      command: process.execPath,
      arguments: ["-e", "process.stdin.pipe(process.stdout)"],
      environment: {},
      input: "one-line-envelope\n",
    });
    const failed = await runner.run({ command: process.execPath, arguments: ["-e", "process.exit(7)"], environment: {} });

    expect(echoed).toEqual({ exitCode: 0, stdout: "one-line-envelope\n", stderr: "" });
    expect(failed.exitCode).toBe(7);
  });

  it("passes argv0 to the child, which multi-call runtimes dispatch on", async () => {
    const runner = new ExecFileCommandRunner();

    const result = await runner.run({
      command: process.execPath,
      argv0: "docker",
      arguments: ["-e", "process.stdout.write(process.argv0)"],
      environment: {},
    });

    expect(result).toEqual({ exitCode: 0, stdout: "docker", stderr: "" });
  });

  it("keeps the command as argv0 when no argv0 is given", async () => {
    const runner = new ExecFileCommandRunner();

    const result = await runner.run({
      command: process.execPath,
      arguments: ["-e", "process.stdout.write(process.argv0)"],
      environment: {},
    });

    expect(result.stdout).toBe(process.execPath);
  });

  it("stops a child whose output exceeds the cap and reports it as a failure exit", async () => {
    const runner = new ExecFileCommandRunner();
    const cap = 16 * 1024 * 1024;

    const result = await runner.run({
      command: process.execPath,
      arguments: ["-e", `process.stdout.write(Buffer.alloc(${cap + 1024 * 1024}, 97))`],
      environment: {},
    });

    expect(result.exitCode).toBe(1);
    expect(Buffer.byteLength(result.stdout)).toBe(cap);
  });
});
