import { describe, expect, it } from "vitest";
import { ClaudeCodeExecutor } from "../src/claude-executor.js";

describe("ClaudeCodeExecutor cost accounting", () => {
  it.each([
    ["missing", { result: "{}" }],
    ["negative", { result: "{}", total_cost_usd: -1 }],
    ["non-numeric", { result: "{}", total_cost_usd: "free" }],
  ])("fails closed when total_cost_usd is %s", async (_description, response) => {
    let called = false;
    const executor = new ClaudeCodeExecutor({
      run: async () => {
        called = true;
        return { exitCode: 0, stdout: JSON.stringify(response), stderr: "" };
      },
    });

    const result = await executor.execute({ phase: "triage", prompt: "p", cwd: "/tmp", maxTurns: 1 });

    expect(called).toBe(true);
    expect(result).toMatchObject({
      kind: "failure",
      failure: { kind: "execution" },
    });
  });
});
