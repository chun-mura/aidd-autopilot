import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { addedHunkBytes, ingestRun, type IngestOptions } from "../src/ingest.js";
import { parseIngestArguments } from "../src/ingest-cli.js";
import { removeDirectories } from "./support/git-fixture.js";
import { FIXTURE_BRANCH, FIXTURE_KNOWLEDGE_BRANCH, produceRun, type BranchStep } from "./support/ingest-fixture.js";

const roots: string[] = [];
afterEach(() => removeDirectories(roots));

const knowledge = {
  paths: ["CLAUDE.md", "docs/agents/**"],
  proposal: { branch: FIXTURE_KNOWLEDGE_BRANCH, maxAddedLines: 5, maxBytes: 200 },
};

async function ingest(knowledgeSteps: BranchStep[] | undefined, extra: Partial<Parameters<typeof produceRun>[0]> = {}, options: Partial<IngestOptions> = { knowledge }) {
  const run = await produceRun({ roots, ...(knowledgeSteps === undefined ? {} : { knowledgeSteps }), ...extra });
  const report = await ingestRun({ inputDirectory: run.inputDirectory, outputDirectory: run.outputDirectory, base: run.base, branch: FIXTURE_BRANCH, ...options });
  return { run, report };
}

describe("ingest of a knowledge proposal", () => {
  it("accepts additions to knowledge files and reports the files and their added lines", async () => {
    const { report, run } = await ingest([
      { path: "CLAUDE.md", contents: "## 検証\n- a\n" },
      { path: "docs/agents/pitfalls.md", contents: "## 落とし穴\n- b\n" },
    ]);
    expect(report.verdict).toBe("accept");
    expect(report.knowledge).toEqual({
      touched_paths: [],
      proposal: {
        verdict: "accept", reasons: [], tip: expect.stringMatching(/^[0-9a-f]{40}$/),
        files: [{ path: "CLAUDE.md", added_lines: 2 }, { path: "docs/agents/pitfalls.md", added_lines: 2 }],
      },
    });
    expect(await readdir(run.outputDirectory)).toContain("knowledge.bundle");
  });

  it.each<[string, BranchStep[], string]>([
    ["a path outside knowledge.paths", [{ path: "src/x.md", contents: "x\n" }], "knowledge-not-knowledge-file:src/x.md"],
    ["a non-markdown file", [{ path: "docs/agents/x.txt", contents: "x\n" }], "knowledge-not-knowledge-file:docs/agents/x.txt"],
    ["an automatically executed path", [{ path: ".claude/settings.json", contents: "{}\n" }], "knowledge-not-knowledge-file:.claude/settings.json"],
    ["a deletion", [{ path: "README.md", remove: true }], "knowledge-not-addition:README.md"],
    ["a symbolic link", [{ path: "CLAUDE.md", symlink: "/etc/passwd" }], "knowledge-mode:CLAUDE.md"],
    ["a file added and removed again", [{ path: "src/a.md", contents: "x\n" }, { path: "src/a.md", remove: true }, { path: "CLAUDE.md", contents: "## a\n- b\n" }], "knowledge-not-knowledge-file:src/a.md"],
    ["too many added lines", [{ path: "CLAUDE.md", contents: "## a\n- 1\n- 2\n- 3\n- 4\n- 5\n" }], "knowledge-too-many-lines"],
    ["too many added bytes", [{ path: "CLAUDE.md", contents: `## a\n- ${"x".repeat(300)}\n` }], "knowledge-too-many-bytes"],
  ])("rejects only the proposal for %s and keeps the run accepted", async (_name, steps, reason) => {
    const { report } = await ingest(steps);
    expect(report.verdict).toBe("accept");
    expect(report.knowledge?.proposal).toMatchObject({ verdict: "reject", tip: null });
    expect(report.knowledge?.proposal?.reasons).toContain(reason);
  });

  it("counts added lines whose text starts with '++ ' toward the byte limit", async () => {
    // Each line is "+++ " plus 60 bytes in the diff; skipping lines that look like a file header would count nothing.
    const { report } = await ingest([{ path: "CLAUDE.md", contents: `${Array.from({ length: 4 }, () => `++ ${"x".repeat(57)}`).join("\n")}\n` }]);
    expect(report.knowledge?.proposal?.reasons).toContain("knowledge-too-many-bytes");
    expect(addedHunkBytes("diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1 @@\n+++ y\n")).toBe(5);
  });

  it.each<[string, BranchStep[]]>([
    ["a modification that removes an existing rule", [{ path: "CLAUDE.md", contents: "# T\n- new\n" }]],
    ["a removal that a later commit restores", [{ path: "CLAUDE.md", contents: "# T\n" }, { path: "CLAUDE.md", contents: "# T\n- keep\n- new\n" }]],
  ])("rejects %s as not append-only", async (_name, steps) => {
    const { report } = await ingest(steps, { baseFiles: { "CLAUDE.md": "# T\n- keep\n" } });
    expect(report.verdict).toBe("accept");
    expect(report.knowledge?.proposal?.reasons).toContain("knowledge-not-append:CLAUDE.md");
  });

  it("accepts lines inserted into an existing file", async () => {
    const { report } = await ingest([{ path: "CLAUDE.md", contents: "# T\n- keep\n- new\n\n## 他\n- x\n" }], { baseFiles: { "CLAUDE.md": "# T\n- keep\n\n## 他\n- x\n" } });
    expect(report.knowledge?.proposal).toMatchObject({ verdict: "accept", files: [{ path: "CLAUDE.md", added_lines: 1 }] });
  });

  it("rejects a knowledge bundle the run may not have: knowledge disabled, a blocked run, or another branch name", async () => {
    const steps = [{ path: "CLAUDE.md", contents: "## a\n- b\n" }];
    expect((await ingest(steps, {}, { knowledge: { paths: knowledge.paths } })).report.knowledge?.proposal?.reasons).toEqual(["knowledge-unexpected"]);
    expect((await ingest(steps, { status: "blocked" })).report.knowledge?.proposal?.reasons).toEqual(["knowledge-unexpected"]);
    expect((await ingest(steps, { resultArtifacts: { knowledge_branch: "aidd/other" } })).report.knowledge?.proposal?.reasons).toEqual(["knowledge-unexpected"]);
  });

  it("reports a named knowledge branch without a bundle", async () => {
    const { report } = await ingest(undefined, { resultArtifacts: { knowledge_branch: FIXTURE_KNOWLEDGE_BRANCH } });
    expect(report.verdict).toBe("accept");
    expect(report.knowledge?.proposal?.reasons).toEqual(["knowledge-bundle-missing"]);
  });

  it("lists the work branch's knowledge files, and reports nothing when the request has no knowledge settings", async () => {
    const touched = await ingest(undefined, { branchFiles: { "CLAUDE.md": "x\n", "src/a.ts": "a\n", "docs/agents/a.md": "a\n" } });
    expect(touched.report.knowledge).toEqual({ touched_paths: ["CLAUDE.md", "docs/agents/a.md"] });
    const none = await ingest(undefined, { branchFiles: { "CLAUDE.md": "x\n" } }, {});
    expect(none.report).not.toHaveProperty("knowledge");
  });

  it("parses the knowledge flags together and refuses a partial set", () => {
    const base = ["--input", "/i", "--output", "/o", "--base", "a".repeat(40), "--branch", "aidd/x"];
    expect(parseIngestArguments([...base, "--knowledge-path", "CLAUDE.md"]).knowledge).toEqual({ paths: ["CLAUDE.md"] });
    expect(parseIngestArguments([
      ...base, "--knowledge-path", "CLAUDE.md", "--knowledge-branch", "aidd/x-knowledge", "--knowledge-max-added-lines", "40", "--knowledge-max-bytes", "4096",
    ]).knowledge).toEqual({ paths: ["CLAUDE.md"], proposal: { branch: "aidd/x-knowledge", maxAddedLines: 40, maxBytes: 4096 } });
    expect(() => parseIngestArguments([...base, "--knowledge-path", "CLAUDE.md", "--knowledge-branch", "aidd/x-knowledge"])).toThrow("go together");
  });
});
