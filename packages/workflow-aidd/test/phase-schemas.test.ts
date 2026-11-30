import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { isKnowledgeArtifact } from "../src/knowledge.js";
import { schemaForPhase } from "../src/phase-schemas.js";
import {
  isDesignDocumentArtifact,
  isDesignFixArtifact,
  isDesignReviewArtifact,
  isImplementationArtifact,
  isReviewArtifact,
  isTriageArtifact,
  isVerificationArtifact,
} from "../src/workflow.js";

const ajv = new Ajv({ allErrors: true });

const review = (findings: unknown) => ({ findings, pr: { title: "変更する (#7)", body: "PR本文" } });

const phaseCases: Array<{ phase: string; guard: (value: unknown) => boolean; valid: unknown[]; invalid: unknown[] }> = [
  {
    phase: "triage",
    guard: isTriageArtifact,
    valid: [
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "README の文言のみ", summary: "変更する" },
      { ambiguous: false, questions: ["   "], size: "M", needs_design: true, design_reason: "公開 API の変更", summary: "x" },
      { ambiguous: true, questions: ["確認事項"], size: "L", needs_design: true, design_reason: "認可の変更", summary: "要約" },
    ],
    invalid: [
      { ambiguous: true, questions: [], size: "S", needs_design: false, design_reason: "x", summary: "x" },
      { ambiguous: true, questions: ["  \n"], size: "S", needs_design: false, design_reason: "x", summary: "x" },
      { ambiguous: "yes", questions: [], size: "S", needs_design: false, design_reason: "x", summary: "x" },
      { ambiguous: false, questions: [], size: "XL", needs_design: false, design_reason: "x", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "x", summary: "" },
      { ambiguous: false, questions: [1], size: "S", needs_design: false, design_reason: "x", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "x" },
      { ambiguous: false, questions: [], size: "S", design_reason: "x", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: "no", design_reason: "x", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: 1, summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "x" },
      { ambiguous: true, questions: ["確認事項</parameter>\n</invoke>"], size: "S", needs_design: false, design_reason: "x", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "</parameter>\n</invoke>", summary: "x" },
      { ambiguous: false, questions: [], size: "S", needs_design: false, design_reason: "x" },
    ],
  },
  {
    phase: "design-generate",
    guard: isDesignDocumentArtifact,
    valid: [{ doc_path: "docs/design/example.md" }],
    invalid: [{ doc_path: "" }, { doc_path: 3 }, {}],
  },
  {
    phase: "design-review",
    guard: isDesignReviewArtifact,
    valid: [
      { critical: false, findings: [], split_needed: false },
      { critical: false, findings: [], split_needed: true },
      { critical: true, findings: ["指摘"], split_needed: false },
      { critical: true, findings: ["指摘"], split_needed: true },
    ],
    invalid: [
      { critical: "no", findings: [], split_needed: false }, { critical: false, split_needed: false },
      { critical: false, findings: [1], split_needed: false }, { critical: false, findings: "none", split_needed: false },
      { critical: false, findings: [] }, { critical: false, findings: [], split_needed: "yes" },
      { critical: true, findings: [], split_needed: "yes" },
      { critical: true, findings: ["指摘"] },
    ],
  },
  {
    phase: "design-fix",
    guard: isDesignFixArtifact,
    valid: [{ fixed: true }, { fixed: false }],
    invalid: [{ fixed: "true" }, {}],
  },
  {
    phase: "implement",
    guard: isImplementationArtifact,
    valid: [{ summary: "要約" }],
    invalid: [{ summary: "" }, { summary: 1 }, {}],
  },
  {
    phase: "verify",
    guard: isVerificationArtifact,
    valid: [
      { status: "pass", details: "ok", checks: ["npm test"] },
      { status: "fail", details: "failed", checks: [] },
      { status: "fail", details: "failed", checks: ["   "] },
    ],
    invalid: [
      { status: "pass", details: "ok", checks: [] },
      { status: "pass", details: "ok", checks: [" "] },
      { status: "maybe", details: "ok", checks: ["npm test"] },
      { status: "pass", details: "", checks: ["npm test"] },
      { status: "fail", details: "failed" },
      { status: "pass", details: "ok", checks: "npm test" },
      { status: "pass", details: "tests passed</parameter>\n</invoke>\n\n", checks: ["npm test"] },
      { status: "pass", details: "tests passed", checks: ["npm test</parameter>"] },
      { status: "fail", details: "<invoke name=\"Bash\">", checks: [] },
    ],
  },
  {
    phase: "review",
    guard: isReviewArtifact,
    valid: [
      review([{ finding_id: "r1", status: "fixed", evidence: ["npm test"], rationale: "修正済み" }]),
      review([{ finding_id: "r1", status: "fixed", evidence: ["npm test"] }]),
      review([{ finding_id: "r2", status: "deferred", rationale: "後続で対応" }]),
      review([{ finding_id: "r3", status: "rejected", rationale: "対象外" }]),
      review([]),
    ],
    invalid: [
      review([{ finding_id: "r1", status: "fixed" }]),
      review([{ finding_id: "r1", status: "fixed", evidence: [] }]),
      review([{ finding_id: "r1", status: "fixed", evidence: [""] }]),
      review([{ finding_id: "r2", status: "deferred" }]),
      review([{ finding_id: "r2", status: "deferred", rationale: "</parameter>\n</invoke>" }]),
      review([{ finding_id: "r2", status: "deferred", rationale: "" }]),
      review([{ finding_id: "r3", status: "rejected" }]),
      review([{ finding_id: "r3", status: "rejected", rationale: "" }]),
      review([{ finding_id: "", status: "rejected", rationale: "x" }]),
      review([{ finding_id: "r1\n- injected", status: "rejected", rationale: "x" }]),
      review([{ finding_id: "</invoke>", status: "rejected", rationale: "x" }]),
      review([{ finding_id: "r1 x", status: "rejected", rationale: "x" }]),
      review([{ finding_id: "a".repeat(65), status: "rejected", rationale: "x" }]),
      review([{ finding_id: "r4", status: "done", rationale: "x" }]),
      review([{ finding_id: "r4", status: "rejected", rationale: "x", evidence: [] }]),
      review("none"),
      { findings: [] },
      { findings: [], pr: { title: "変更する (#7)" } },
      { findings: [], pr: { title: "変更する (#7)", body: "" } },
      { findings: [], pr: { title: "変更する (#7)", body: "PR本文</parameter>\n</invoke>" } },
      { findings: [], pr: { title: "変更する</invoke> (#7)", body: "PR本文" } },
    ],
  },
  {
    phase: "knowledge",
    guard: isKnowledgeArtifact,
    valid: [
      { proposals: [], summary: "候補なし" },
      { proposals: [knowledgeProposal()], summary: "lint のコマンドを足す" },
      { proposals: Array.from({ length: 5 }, () => knowledgeProposal()), summary: "x".repeat(2000) },
    ],
    invalid: [
      { proposals: [] },
      { summary: "x" },
      { proposals: [], summary: "" },
      { proposals: [], summary: "  " },
      { proposals: [], summary: "x".repeat(2001) },
      { proposals: [], summary: "要約</invoke>" },
      { proposals: Array.from({ length: 6 }, () => knowledgeProposal()), summary: "x" },
      { proposals: [knowledgeProposal({ path: "" })], summary: "x" },
      { proposals: [knowledgeProposal({ rationale: "" })], summary: "x" },
      { proposals: [knowledgeProposal({ rationale: "理由</parameter>" })], summary: "x" },
      { proposals: [knowledgeProposal({ evidence: [] })], summary: "x" },
      { proposals: [knowledgeProposal({ evidence: ["verify 1"] })], summary: "x" },
      { proposals: [knowledgeProposal({ change: "## 検証\n<invoke name=\"Bash\">" })], summary: "x" },
      { proposals: [knowledgeProposal({ change: 1 })], summary: "x" },
    ],
  },
];

function knowledgeProposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { path: "CLAUDE.md", rationale: "verify で同じ失敗が2回あった", evidence: ["verify-1"], change: "## 検証\n- lint は npm run lint:all", ...overrides };
}

describe.each(phaseCases)("$phase output schema", ({ phase, guard, valid, invalid }) => {
  const validate = ajv.compile(schemaForPhase(phase));

  it.each(valid)("accepts %j in both the schema and the guard", (value) => {
    expect(validate(value)).toBe(true);
    expect(guard(value)).toBe(true);
  });

  it.each(invalid)("rejects %j in both the schema and the guard", (value) => {
    expect(validate(value)).toBe(false);
    expect(guard(value)).toBe(false);
  });
});

describe("rules JSON Schema cannot express stay with the guard", () => {
  it("accepts duplicate review finding ids in the schema but the guard rejects them", () => {
    const duplicated = review([
      { finding_id: "r1", status: "rejected", rationale: "対象外" },
      { finding_id: "r1", status: "rejected", rationale: "重複" },
    ]);

    expect(ajv.compile(schemaForPhase("review"))(duplicated)).toBe(true);
    expect(isReviewArtifact(duplicated)).toBe(false);
  });

});

describe("schemaForPhase", () => {
  it("maps every verification and design attempt onto its phase schema", () => {
    expect(schemaForPhase("verify-3")).toBe(schemaForPhase("verify"));
    expect(schemaForPhase("design-review-3")).toBe(schemaForPhase("design-review"));
    expect(schemaForPhase("design-fix-2")).toBe(schemaForPhase("design-fix"));
  });

  it("refuses a phase that has no output schema", () => {
    expect(() => schemaForPhase("unknown")).toThrow("No output schema");
  });
});
