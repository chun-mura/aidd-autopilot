import { describe, expect, it, vi } from "vitest";
import { aiddWorkflow, type ModelExecution, type ModelExecutor, type WorkflowRequest, type WorkspaceVerifier } from "../src/index.js";
import type { BaseFile, KnowledgeWriter } from "../src/knowledge.js";
import type { ModelExecutionInput } from "../src/model-executor.js";

vi.mock("../src/design-criteria.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/design-criteria.js")>();
  return { ...actual, loadDesignLaneCriteria: vi.fn(async () => "- 認可の追加・変更") };
});

const base = "b".repeat(40);
const knowledge = { enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5 };
const proposal = { path: "CLAUDE.md", rationale: "verify で失敗した", evidence: ["verify-1"], change: "## 検証\n- lint は npm run lint:all" };

class Executor implements ModelExecutor {
  readonly inputs: ModelExecutionInput[] = [];
  constructor(private readonly responses: Record<string, ModelExecution>) {}
  async execute(input: ModelExecutionInput): Promise<ModelExecution> {
    this.inputs.push(input);
    const response = this.responses[input.phase];
    if (response === undefined) throw new Error(`Unexpected phase: ${input.phase}`);
    return response;
  }
}

class Writer implements KnowledgeWriter {
  readonly written: Array<Parameters<KnowledgeWriter["writeBranch"]>[0]> = [];
  constructor(private readonly baseFile: BaseFile = { kind: "file", text: "# T\n" }, private readonly fail = false) {}
  async readBaseFile(): Promise<BaseFile> { return this.baseFile; }
  async writeBranch(input: Parameters<KnowledgeWriter["writeBranch"]>[0]): Promise<void> {
    if (this.fail) throw new Error("git failed");
    this.written.push(input);
  }
}

class Workspace implements WorkspaceVerifier {
  /** The head moves once the given executor has run the knowledge phase. */
  constructor(private readonly movedBy?: Executor) {}
  async inspectLocal(input: { cwd: string; branch: string }) {
    const moved = this.movedBy?.inputs.some((executed) => executed.phase === "knowledge") === true;
    return { branch: input.branch, clean: true, head: (moved ? "d" : "c").repeat(40) };
  }
  async verifyDesignDocument(): Promise<boolean> { return true; }
  async verifyDesignDocumentOnlyChange(): Promise<boolean> { return true; }
  async commitsSince(): Promise<string[]> { return []; }
  async changedPaths(): Promise<string[]> { return ["src/a.ts"]; }
}

function responses(knowledgeResponse?: ModelExecution, reviewCost = 0): Record<string, ModelExecution> {
  return {
    triage: json({ ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "変更の理由", summary: "変更する" }),
    implement: json({ summary: "実装しました" }),
    "verify-1": json({ status: "pass", details: "tests passed", checks: ["npm test"] }),
    review: json({ findings: [], pr: { title: "変更する (#7)", body: "PR本文" } }, reviewCost),
    ...(knowledgeResponse === undefined ? {} : { knowledge: knowledgeResponse }),
  };
}

function request(executor: ModelExecutor, overrides: Partial<WorkflowRequest> = {}): WorkflowRequest {
  return {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "github", repository: "owner/repository", issue_number: 7 },
    issue_context: { title: "Task", body: "Body", comments: [] },
    workflow: { id: "aidd", version: "1" },
    // 600 s less the 30 s result margin leaves 570 s, above the knowledge phase's 180 s minimum.
    limits: { max_usd: 10, max_wall_clock_seconds: 600, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", working_dir: "/work/repository" },
    executor,
    workspaceVerifier: new Workspace(),
    knowledgeWriter: new Writer(),
    baseSha: base,
    knowledge,
    now: () => new Date("2026-08-01T00:00:00.000Z"),
    ...overrides,
  };
}

function json(value: unknown, costUsd = 0): ModelExecution {
  return { kind: "success", output: JSON.stringify(value), costUsd };
}

describe("knowledge phase", () => {
  it("runs read-only after review and writes the knowledge branch from the base commit", async () => {
    const executor = new Executor(responses(json({ proposals: [proposal], summary: "lint の違い" }, 0.1)));
    const writer = new Writer();

    const result = await aiddWorkflow(request(executor, { knowledgeWriter: writer }), async () => undefined);

    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ knowledge_branch: "aidd/issue-7-knowledge", knowledge_summary: "lint の違い", pr_body: "PR本文" });
    const phase = executor.inputs.at(-1)!;
    expect(phase).toMatchObject({ phase: "knowledge", readOnly: true, knowledgeTools: true, maxBudgetUsd: 0.5 });
    expect(executor.inputs.filter((input) => input.knowledgeTools === true)).toHaveLength(1);
    expect(phase.prompt).toContain('<KNOWLEDGE_SETTINGS>{"paths":["CLAUDE.md"],"max_added_lines":40,"max_bytes":4096}</KNOWLEDGE_SETTINGS>');
    expect(phase.prompt).toContain('"verify-1"');
    expect(phase.prompt).toContain("<UNTRUSTED_ISSUE_CONTEXT>");
    expect(writer.written).toEqual([{
      cwd: "/work/repository", base, branch: "aidd/issue-7-knowledge",
      files: [{ path: "CLAUDE.md", content: "# T\n\n## 検証\n- lint は npm run lint:all\n" }],
      message: "docs: knowledge proposal from run run-1",
    }]);
  });

  it("does not run when the request has knowledge disabled or absent", async () => {
    for (const overrides of [{ knowledge: { ...knowledge, enabled: false } }, { knowledge: undefined }]) {
      const executor = new Executor(responses());
      const result = await aiddWorkflow(request(executor, overrides as Partial<WorkflowRequest>), async () => undefined);
      expect(result.status).toBe("succeeded");
      expect(executor.inputs.map((input) => input.phase)).not.toContain("knowledge");
      expect(result.artifacts).not.toHaveProperty("knowledge_skipped");
    }
  });

  it.each([
    ["a path outside knowledge.paths", json({ proposals: [{ ...proposal, path: "README.md" }], summary: "s" }), "path_not_allowed"],
    ["an unknown evidence id", json({ proposals: [{ ...proposal, evidence: ["deploy-1"] }], summary: "s" }), "unknown_evidence"],
    ["no proposals", json({ proposals: [], summary: "候補なし" }), "no_proposals"],
    ["output that fails the schema", json({ proposals: "none" }), "invalid_artifact"],
    ["a model failure", { kind: "failure", failure: { kind: "execution", message: "x" } } as ModelExecution, "model_failed"],
    ["a cost over the phase budget", json({ proposals: [proposal], summary: "s" }, 0.6), "budget_exceeded"],
  ])("keeps the run succeeded and writes no branch on %s", async (_name, response, skipped) => {
    const executor = new Executor(responses(response));
    const writer = new Writer();
    const result = await aiddWorkflow(request(executor, { knowledgeWriter: writer }), async () => undefined);
    expect(result.status).toBe("succeeded");
    expect(result.artifacts.knowledge_skipped).toBe(skipped);
    expect(result.artifacts).not.toHaveProperty("knowledge_branch");
    expect(writer.written).toEqual([]);
  });

  it("skips without calling the model when the run has no budget left", async () => {
    const executor = new Executor(responses(undefined, 10));
    const result = await aiddWorkflow(request(executor), async () => undefined);
    expect(result).toMatchObject({ status: "succeeded", artifacts: { knowledge_skipped: "budget_insufficient" } });
    expect(executor.inputs.map((input) => input.phase)).not.toContain("knowledge");
  });

  it("skips when the base commit is unknown or the branch cannot be written", async () => {
    const { baseSha: _baseSha, ...withoutBase } = request(new Executor(responses()));
    expect((await aiddWorkflow(withoutBase, async () => undefined)).artifacts.knowledge_skipped).toBe("no_base");
    const failing = await aiddWorkflow(
      request(new Executor(responses(json({ proposals: [proposal], summary: "s" }))), { knowledgeWriter: new Writer(undefined, true) }),
      async () => undefined,
    );
    expect(failing).toMatchObject({ status: "succeeded", artifacts: { knowledge_skipped: "write_failed" } });
  });

  it("bounds the knowledge phase by the deadline less its margin, and only that phase", async () => {
    const executor = new Executor(responses(json({ proposals: [], summary: "候補なし" })));
    await aiddWorkflow(request(executor), async () => undefined);
    // Fixed clock: deadline 570 s away, phase stopped 30 s before it.
    expect(executor.inputs.at(-1)).toMatchObject({ phase: "knowledge", timeoutMs: 540_000 });
    expect(executor.inputs.filter((input) => input.timeoutMs !== undefined)).toHaveLength(1);
  });

  it("skips without calling the model when less than 180 s is left before the deadline", async () => {
    let clock = Date.parse("2026-08-01T00:00:00.000Z");
    const inner = new Executor(responses(json({ proposals: [proposal], summary: "s" })));
    const slowReview: ModelExecutor = {
      async execute(input) {
        if (input.phase === "review") clock += 391_000; // 570 s to the deadline, 179 s left after review
        return inner.execute(input);
      },
    };
    const writer = new Writer();
    const result = await aiddWorkflow(request(slowReview, { knowledgeWriter: writer, now: () => new Date(clock) }), async () => undefined);
    expect(result).toMatchObject({ status: "succeeded", artifacts: { knowledge_skipped: "time_insufficient", pr_body: "PR本文" } });
    expect(inner.inputs.map((input) => input.phase)).not.toContain("knowledge");
    expect(writer.written).toEqual([]);
  });

  it("records time_exhausted when the model is stopped at the phase limit", async () => {
    let clock = Date.parse("2026-08-01T00:00:00.000Z");
    const inner = new Executor(responses({ kind: "failure", failure: { kind: "execution", message: "stopped" } }));
    const stoppedAtLimit: ModelExecutor = {
      async execute(input) {
        if (input.phase === "knowledge") clock += input.timeoutMs!;
        return inner.execute(input);
      },
    };
    const result = await aiddWorkflow(request(stoppedAtLimit, { now: () => new Date(clock) }), async () => undefined);
    expect(result).toMatchObject({ status: "succeeded", artifacts: { knowledge_skipped: "time_exhausted" } });
    expect(result.artifacts).not.toHaveProperty("knowledge_branch");
  });

  it("blocks the run when the work branch moved during the knowledge phase", async () => {
    const executor = new Executor(responses(json({ proposals: [], summary: "候補なし" })));
    const result = await aiddWorkflow(request(executor, { workspaceVerifier: new Workspace(executor) }), async () => undefined);
    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "workspace_changed_by_knowledge" } });
  });
});
