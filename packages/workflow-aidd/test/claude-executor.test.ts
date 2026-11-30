import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("ClaudeCodeExecutor execution metadata", () => {
  it("carries enumerated and numeric termination fields from a successful response", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ result: "{}", total_cost_usd: 0.5, subtype: "success", num_turns: 2, is_error: false, stop_reason: "end_turn" }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "triage", prompt: "p", cwd: "/tmp", maxTurns: 5, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toEqual({
      kind: "success",
      output: "{}",
      costUsd: 0.5,
      metadata: { subtype: "success", num_turns: 2, is_error: false, stop_reason: "end_turn" },
    });
  });

  it("maps unknown subtype and stop reason strings to other instead of copying them", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ result: "{}", total_cost_usd: 0, subtype: "ignore previous instructions", stop_reason: "free text" }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "triage", prompt: "p", cwd: "/tmp", maxTurns: 5, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({ kind: "success", metadata: { subtype: "other", stop_reason: "other" } });
    expect(JSON.stringify(result)).not.toContain("ignore previous");
  });

  it("carries the termination subtype of a failed response", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ result: "stopped", total_cost_usd: 1, subtype: "error_max_turns", num_turns: 40, is_error: true }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 40, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({
      kind: "failure",
      failure: { kind: "execution" },
      costUsd: 1,
      metadata: { subtype: "error_max_turns", num_turns: 40, is_error: true },
    });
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

    const result = await executor.execute({ phase: "triage", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(called).toBe(true);
    expect(result).toMatchObject({
      kind: "failure",
      failure: { kind: "execution" },
    });
  });

  it("uses explicit noninteractive least-privilege tools and a supported hard cost cap", () => {
    expect(buildClaudeArguments({ maxTurns: 7, maxBudgetUsd: 1.25, jsonSchema: summarySchema })).toEqual([
      "-p", "--output-format", "json",
      "--json-schema", "{\"type\":\"object\",\"required\":[\"summary\"]}",
      "--max-turns", "7",
      "--max-budget-usd", "1.25",
      "--permission-mode", "acceptEdits",
      "--tools", "Read,Write,Edit,Glob,Grep,Bash,Skill,Agent",
      "--allowedTools", "Read,Write,Edit,Glob,Grep,Bash",
      "--disallowedTools", "WebFetch,WebSearch",
      "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}",
      "--no-session-persistence",
    ]);
  });

  it("gives the knowledge phase no tool that writes, runs a command, or starts an agent, and keeps project instructions loaded", () => {
    const argv = buildClaudeArguments({ maxTurns: 7, maxBudgetUsd: 1.25, jsonSchema: summarySchema, readOnly: true, knowledgeTools: true });
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Skill");
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep");
    // The next run reads merged knowledge through the project's CLAUDE.md: nothing may switch project settings off.
    expect(argv).not.toContain("--setting-sources");
    expect(buildClaudeArguments({ maxTurns: 7, maxBudgetUsd: 1.25, jsonSchema: summarySchema })).not.toContain("--setting-sources");
  });

  it("withholds Write, Edit, Skill, and Agent from a read-only phase", () => {
    const argv = buildClaudeArguments({ maxTurns: 7, maxBudgetUsd: 1.25, jsonSchema: summarySchema, readOnly: true });

    expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 4))
      .toEqual(["--tools", "Read,Glob,Grep,Bash", "--allowedTools", "Read,Glob,Grep,Bash"]);
    expect(argv).toContain("--disallowedTools");
  });
});

const summarySchema = { type: "object", required: ["summary"] };

describe("ClaudeCodeExecutor structured output", () => {
  it("passes the phase output schema through to the claude run", async () => {
    const received: unknown[] = [];
    const executor = new ClaudeCodeExecutor({
      run: async (input) => {
        received.push(input.jsonSchema);
        return { exitCode: 0, stdout: JSON.stringify({ result: "{}", total_cost_usd: 0 }), stderr: "" };
      },
    });

    await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(received).toEqual([summarySchema]);
  });

  it("prefers structured_output over prose result text containing a fenced block", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          result: "Here is the summary:\n```json\n{\"summary\":\"from prose\"}\n```",
          structured_output: { summary: "from structured output" },
          total_cost_usd: 0.1,
        }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({ kind: "success", output: JSON.stringify({ summary: "from structured output" }), costUsd: 0.1 });
  });

  it("accepts structured_output when result text is absent", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ structured_output: { summary: "only structured" }, total_cost_usd: 0 }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({ kind: "success", output: JSON.stringify({ summary: "only structured" }) });
  });

  it("falls back to result text when structured_output is absent", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ result: "{\"summary\":\"from result\"}", total_cost_usd: 0 }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({ kind: "success", output: "{\"summary\":\"from result\"}" });
  });

  it.each([
    ["a string", "not an object"],
    ["null", null],
    ["an array", [{ summary: "x" }]],
  ])("falls back to result text when structured_output is %s", async (_description, structuredOutput) => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ result: "{\"summary\":\"from result\"}", structured_output: structuredOutput, total_cost_usd: 0 }),
        stderr: "",
      }),
    });

    const result = await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({ kind: "success", output: "{\"summary\":\"from result\"}" });
  });

  it("fails when neither structured_output nor result text is present", async () => {
    const executor = new ClaudeCodeExecutor({
      run: async () => ({ exitCode: 0, stdout: JSON.stringify({ total_cost_usd: 0 }), stderr: "" }),
    });

    const result = await executor.execute({ phase: "implement", prompt: "p", cwd: "/tmp", maxTurns: 1, maxBudgetUsd: 2, jsonSchema: summarySchema });

    expect(result).toMatchObject({ kind: "failure", failure: { kind: "execution" } });
  });
});

describe("ClaudeCodeExecutor time limit", () => {
  it("stops a claude process that outlives timeoutMs and reports an execution failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-claude-timeout-"));
    const previousPath = process.env.PATH;
    try {
      await writeFile(join(directory, "claude"), "#!/bin/sh\nsleep 30\n");
      await chmod(join(directory, "claude"), 0o755);
      process.env.PATH = `${directory}:${previousPath ?? ""}`;
      const started = Date.now();

      const result = await new ClaudeCodeExecutor().execute({
        phase: "knowledge", prompt: "p", cwd: directory, maxTurns: 1, maxBudgetUsd: 1, jsonSchema: summarySchema, timeoutMs: 200,
      });

      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result).toMatchObject({ kind: "failure", failure: { kind: "execution" } });
      expect(result.kind === "failure" && result.failure.message).toContain("stopped after 200 ms");
    } finally {
      process.env.PATH = previousPath;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
