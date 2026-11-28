import { describe, expect, it } from "vitest";
import { buildClaudeArguments, ClaudeCodeExecutor, takeModelCredential } from "../src/claude-executor.js";

describe("takeModelCredential", () => {
  it("removes the handed-over credential from the workflow's environment and returns it once", () => {
    const environment: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      AIDD_WORKFLOW_MODEL_TOKEN: "AIDD_FAKE_SECRET_taken",
      AIDD_WORKFLOW_MODEL_ENV: "CLAUDE_CODE_OAUTH_TOKEN",
    };

    const credential = takeModelCredential(environment);

    expect(credential).toEqual({ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "AIDD_FAKE_SECRET_taken" });
    expect(environment).toEqual({ PATH: "/usr/bin" });
    expect(takeModelCredential(environment)).toBeUndefined();
  });

  it("refuses a credential name the workflow does not support", () => {
    const environment: NodeJS.ProcessEnv = {
      AIDD_WORKFLOW_MODEL_TOKEN: "AIDD_FAKE_SECRET_other",
      AIDD_WORKFLOW_MODEL_ENV: "GH_TOKEN",
    };

    expect(() => takeModelCredential(environment)).toThrow("not supported");
    expect(environment).toEqual({});
  });
});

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
      "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}",
      "--no-session-persistence",
    ]);
  });
});
