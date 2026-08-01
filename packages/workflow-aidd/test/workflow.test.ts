import { describe, expect, it } from "vitest";
import {
  aiddWorkflow,
  type ModelExecution,
  type ModelExecutor,
  type WorkspaceVerifier,
  type WorkflowRequest,
} from "../src/index.js";

class ScriptedExecutor implements ModelExecutor {
  readonly phases: string[] = [];

  constructor(private readonly responses: Record<string, ModelExecution>) {}

  async execute(input: { phase: string; prompt: string; cwd: string; maxTurns: number }): Promise<ModelExecution> {
    this.phases.push(input.phase);
    const response = this.responses[input.phase];
    if (response === undefined) throw new Error(`Unexpected phase: ${input.phase}`);
    return response;
  }
}

describe("aiddWorkflow", () => {
  it("stops at needs_info without entering implementation", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: true, questions: ["確認事項"], size: "S", summary: "x" }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result.status).toBe("needs_info");
    expect(result.artifacts.questions).toBe('["確認事項"]');
    expect(executor.phases).toEqual(["triage"]);
  });

  it("skips design for S and returns branch and PR metadata after review", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "S", summary: "変更する" }),
      implement: json({ summary: "実装しました" }),
      "verify-1": json({ status: "pass", details: "tests passed", checks: ["npm test"] }),
      review: json({
        findings: [{ finding_id: "r1", status: "fixed", evidence: ["npm test"], rationale: "修正済み" }],
        pr: { title: "変更する (#7)", body: "PR本文" },
      }),
    });
    const events: unknown[] = [];

    const result = await aiddWorkflow(request(executor), async (event) => { events.push(event); });

    expect(result).toMatchObject({
      status: "succeeded",
      artifacts: {
        branch: "aidd/issue-7",
        pr_title: "変更する (#7)",
        pr_body: "PR本文",
      },
    });
    expect(executor.phases).toEqual(["triage", "implement", "verify-1", "review"]);
    expect(events).toHaveLength(8);
  });

  it("limits design reviews to three and fix sessions to two", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "M", summary: "変更する" }),
      "design-generate": json({ doc_path: "docs/design/change.md" }),
      "design-review-1": json({ critical: true, findings: ["first"] }),
      "design-fix-1": json({ fixed: true }),
      "design-review-2": json({ critical: true, findings: ["second"] }),
      "design-fix-2": json({ fixed: true }),
      "design-review-3": json({ critical: true, findings: ["third"] }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result.status).toBe("blocked");
    expect(result.artifacts.failure_code).toBe("design_rejected");
    expect(executor.phases).toEqual([
      "triage", "design-generate", "design-review-1", "design-fix-1",
      "design-review-2", "design-fix-2", "design-review-3",
    ]);
  });

  it("limits verification to three attempts", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "S", summary: "変更する" }),
      implement: json({ summary: "実装しました" }),
      "verify-1": json({ status: "fail", details: "first", checks: ["npm test"] }),
      "verify-2": json({ status: "fail", details: "second", checks: ["npm test"] }),
      "verify-3": json({ status: "fail", details: "third", checks: ["npm test"] }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result.status).toBe("blocked");
    expect(result.artifacts.failure_code).toBe("verification_failed");
    expect(executor.phases).toEqual(["triage", "implement", "verify-1", "verify-2", "verify-3"]);
  });

  it("blocks a review artifact that repeats a finding disposition", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "S", summary: "変更する" }),
      implement: json({ summary: "実装しました" }),
      "verify-1": json({ status: "pass", details: "tests passed", checks: ["npm test"] }),
      review: json({
        findings: [
          { finding_id: "r1", status: "fixed", evidence: ["npm test"] },
          { finding_id: "r1", status: "rejected", rationale: "duplicate" },
        ],
        pr: { title: "変更する (#7)", body: "PR本文" },
      }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "invalid_review_artifact" } });
  });

  it("blocks ambiguous triage with no actionable question", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: true, questions: [], size: "S", summary: "x" }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "invalid_triage_artifact" } });
  });

  it("blocks ambiguous triage with a whitespace-only question", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: true, questions: ["   "], size: "S", summary: "x" }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "invalid_triage_artifact" } });
  });

  it("blocks a passing verification artifact with no executed check", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "S", summary: "変更する" }),
      implement: json({ summary: "実装しました" }),
      "verify-1": json({ status: "pass", details: "tests passed", checks: [] }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "invalid_verify_1_artifact" } });
  });

  it("blocks a passing verification artifact with a whitespace-only check", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "S", summary: "変更する" }),
      implement: json({ summary: "実装しました" }),
      "verify-1": json({ status: "pass", details: "tests passed", checks: ["   "] }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "invalid_verify_1_artifact" } });
  });

  it("does not enter design review when the workspace cannot verify the generated design document", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "M", summary: "変更する" }),
      "design-generate": json({ doc_path: "docs/design/change.md" }),
    });
    const workspace = new ScriptedWorkspace({ designDocumentVerified: false });

    const result = await aiddWorkflow(request(executor, workspace), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "design_document_unverified" } });
    expect(executor.phases).toEqual(["triage", "design-generate"]);
  });

  it("does not succeed unless the requested branch is clean and pushed", async () => {
    const executor = successfulSExecutor();
    const workspace = new ScriptedWorkspace({ clean: false, remoteBranchPushed: false });

    const result = await aiddWorkflow(request(executor, workspace), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "workspace_not_ready" } });
  });

  it("uses the model-neutral failure kind from an alternative executor", async () => {
    const executor: ModelExecutor = {
      async execute() {
        return { kind: "failure", failure: { kind: "authentication", message: "expired" } };
      },
    };

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "model_authentication_failed" } });
  });

  it("does not enter design review for an unsafe design document path", async () => {
    const executor = new ScriptedExecutor({
      triage: json({ ambiguous: false, questions: [], size: "M", summary: "変更する" }),
      "design-generate": json({ doc_path: "../outside.md" }),
    });

    const result = await aiddWorkflow(request(executor), async () => undefined);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "invalid_design_document_path" } });
    expect(executor.phases).toEqual(["triage", "design-generate"]);
  });
});

class ScriptedWorkspace implements WorkspaceVerifier {
  constructor(private readonly state: { branch?: string; clean?: boolean; remoteBranchPushed?: boolean; designDocumentVerified?: boolean } = {}) {}

  async inspect(input: { cwd: string; branch: string }) {
    return {
      branch: this.state.branch ?? input.branch,
      clean: this.state.clean ?? true,
      remoteBranchPushed: this.state.remoteBranchPushed ?? true,
    };
  }

  async verifyDesignDocument(): Promise<boolean> {
    return this.state.designDocumentVerified ?? true;
  }
}

function request(executor: ModelExecutor, workspace: WorkspaceVerifier = new ScriptedWorkspace()): WorkflowRequest {
  return {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "github", repository: "owner/repository", issue_number: 7 },
    issue_context: { title: "Task", body: "Body", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", working_dir: "/work/repository" },
    executor,
    workspaceVerifier: workspace,
    now: () => new Date("2026-08-01T00:00:00.000Z"),
  };
}

function successfulSExecutor(): ScriptedExecutor {
  return new ScriptedExecutor({
    triage: json({ ambiguous: false, questions: [], size: "S", summary: "変更する" }),
    implement: json({ summary: "実装しました" }),
    "verify-1": json({ status: "pass", details: "tests passed", checks: ["npm test"] }),
    review: json({
      findings: [{ finding_id: "r1", status: "fixed", evidence: ["npm test"] }],
      pr: { title: "変更する (#7)", body: "PR本文" },
    }),
  });
}

function json(value: unknown): ModelExecution {
  return { kind: "success", output: JSON.stringify(value) };
}
