import { describe, expect, it } from "vitest";
import { buildClaudeArguments, ClaudeCodeExecutor } from "../src/claude-executor.js";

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

    const result = await executor.execute({ phase: "triage", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2 });

    expect(called).toBe(true);
    expect(result).toMatchObject({
      kind: "failure",
      failure: { kind: "execution" },
    });
  });

  it("uses explicit noninteractive least-privilege tools and a supported hard cost cap", () => {
    expect(buildClaudeArguments({ maxTurns: 7, maxBudgetUsd: 1.25 })).toEqual([
      "-p", "--output-format", "json",
      "--max-turns", "7",
      "--max-budget-usd", "1.25",
      "--permission-mode", "acceptEdits",
      "--allowedTools", "Read,Write,Edit,Glob,Grep,Bash",
      "--disallowedTools", "WebFetch,WebSearch",
      "--no-session-persistence",
    ]);
  });
});
