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
});
