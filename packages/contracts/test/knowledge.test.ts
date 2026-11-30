import { describe, expect, it } from "vitest";
import {
  isKnowledgeFile,
  knowledgeBranchFor,
  knowledgePathPatternProblem,
  validateRepositoryConfig,
  validateRunRequest,
} from "../src/index.js";

const request = {
  schema_version: 1,
  run_id: "run-1",
  task: { provider: "github", repository: "o/r", issue_number: 7 },
  issue_context: { title: "x", body: "", comments: [] },
  workflow: { id: "aidd", version: "1" },
  limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
  workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
};
const knowledge = { enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5 };

describe("knowledge contract", () => {
  it("accepts a pinned knowledge section in the request and requires every field", () => {
    expect(validateRunRequest({ ...request, knowledge })).toMatchObject({ ok: true });
    const { max_usd: _maxUsd, ...missing } = knowledge;
    expect(validateRunRequest({ ...request, knowledge: missing })).toMatchObject({ ok: false });
    expect(validateRunRequest({ ...request, knowledge: { ...knowledge, max_added_lines: 201 } })).toMatchObject({ ok: false });
    expect(validateRunRequest({ ...request, knowledge: { ...knowledge, max_bytes: 16385 } })).toMatchObject({ ok: false });
    expect(validateRunRequest({ ...request, knowledge: { ...knowledge, paths: [] } })).toMatchObject({ ok: false });
  });

  it("accepts a repository knowledge section with every field optional and bounds the pull request cap", () => {
    expect(validateRepositoryConfig({ schema_version: 1, knowledge: {} })).toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, knowledge: { enabled: true, max_open_pull_requests: 3 } })).toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, knowledge: { max_open_pull_requests: 4 } })).toMatchObject({ ok: false });
    expect(validateRepositoryConfig({ schema_version: 1, knowledge: { branch: "x" } })).toMatchObject({ ok: false });
  });

  it("derives the knowledge branch from the work branch", () => {
    expect(knowledgeBranchFor("aidd/o-r-issue-7-run")).toBe("aidd/o-r-issue-7-run-knowledge");
  });

  it.each(["CLAUDE.md", "AGENTS.md", "docs/**", "docs/agents/**", "docs/agents/pitfalls.md"])("allows the pattern %s", (pattern) => {
    expect(knowledgePathPatternProblem(pattern)).toBeUndefined();
  });

  it.each([
    ".claude/**", ".github/**", ".aidd/autopilot.json", "src/**", "README.md", "/CLAUDE.md", "docs/../CLAUDE.md",
    "docs/.claude/**", "docs/*.md", "docs/agents", "docs\\x.md", "docs/a/**/b.md", "claude.md",
  ])("refuses the pattern %s", (pattern) => {
    expect(knowledgePathPatternProblem(pattern)).toBeDefined();
  });

  it("matches knowledge files case-sensitively and only as plain .md paths", () => {
    const patterns = ["CLAUDE.md", "docs/agents/**"];
    expect(isKnowledgeFile("CLAUDE.md", patterns)).toBe(true);
    expect(isKnowledgeFile("docs/agents/a/b.md", patterns)).toBe(true);
    expect(isKnowledgeFile("claude.md", patterns)).toBe(false);
    expect(isKnowledgeFile("docs/agents/x.txt", patterns)).toBe(false);
    expect(isKnowledgeFile("docs/agents/.claude/x.md", patterns)).toBe(false);
    expect(isKnowledgeFile("docs/agents/../../CLAUDE.md", patterns)).toBe(false);
    expect(isKnowledgeFile("docs/agentsx/a.md", patterns)).toBe(false);
    expect(isKnowledgeFile("AGENTS.md", patterns)).toBe(false);
  });
});
