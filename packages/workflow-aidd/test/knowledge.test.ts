import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitKnowledgeWriter } from "../src/git-knowledge-writer.js";
import { applyKnowledgeChange, type BaseFile, type KnowledgeProposal, planKnowledge } from "../src/knowledge.js";

const settings = { enabled: true, paths: ["CLAUDE.md", "docs/agents/**"], max_added_lines: 10, max_bytes: 400, max_usd: 0.5 };
const proposal = (overrides: Partial<KnowledgeProposal> = {}): KnowledgeProposal => ({
  path: "CLAUDE.md", rationale: "r", evidence: ["verify-1"], change: "## 検証\n- lint は npm run lint:all", ...overrides,
});
const plan = (proposals: KnowledgeProposal[], base: Record<string, BaseFile> = {}) => planKnowledge({
  artifact: { proposals, summary: "s" },
  settings,
  materialIds: new Set(["verify-1", "review"]),
  readBaseFile: async (path) => base[path] ?? { kind: "absent" },
});

describe("applyKnowledgeChange", () => {
  it("creates the file from the change when it is absent", () => {
    expect(applyKnowledgeChange(undefined, "## 検証\n- a")).toBe("## 検証\n- a\n");
  });

  it("adds to the end of the one section whose heading matches, before the blank lines and the next heading", () => {
    const existing = "# T\n\n## 検証\n- old\n\n## 他\n- x\n";
    expect(applyKnowledgeChange(existing, "## 検証\n- new")).toBe("# T\n\n## 検証\n- old\n- new\n\n## 他\n- x\n");
  });

  it("treats a deeper heading as part of the section", () => {
    const existing = "## 検証\n- old\n### 詳細\n- d\n## 他\n";
    expect(applyKnowledgeChange(existing, "## 検証\n- new")).toBe("## 検証\n- old\n### 詳細\n- d\n- new\n## 他\n");
  });

  it("appends a new section when the heading is absent or appears twice", () => {
    expect(applyKnowledgeChange("# T\n- x\n", "## 検証\n- new")).toBe("# T\n- x\n\n## 検証\n- new\n");
    expect(applyKnowledgeChange("## 検証\n## 検証\n", "## 検証\n- new")).toBe("## 検証\n## 検証\n\n## 検証\n- new\n");
  });

  it("adds a final newline to a file that had none", () => {
    expect(applyKnowledgeChange("## 検証\n- old", "## 検証\n- new")).toBe("## 検証\n- old\n- new\n");
  });
});

describe("planKnowledge", () => {
  it("builds each file from the base commit and applies proposals for one file in order", async () => {
    await expect(plan([proposal(), proposal({ change: "## 他\n- b" })], { "CLAUDE.md": { kind: "file", text: "# T\n" } }))
      .resolves.toEqual({ files: [{ path: "CLAUDE.md", content: "# T\n\n## 検証\n- lint は npm run lint:all\n\n## 他\n- b\n" }] });
  });

  it("skips an empty proposal list", async () => {
    await expect(plan([])).resolves.toEqual({ skipped: "no_proposals" });
  });

  it.each([".claude/settings.md", "README.md", "docs/other/x.md", "docs/agents/x.txt", "claude.md"])("refuses the path %s", async (path) => {
    await expect(plan([proposal({ path })])).resolves.toEqual({ skipped: "path_not_allowed" });
  });

  it("refuses evidence that names no run material", async () => {
    await expect(plan([proposal({ evidence: ["verify-9"] })])).resolves.toEqual({ skipped: "unknown_evidence" });
  });

  it.each(["- no heading", "## heading only", "## heading\n   "])("refuses the change %j", async (change) => {
    await expect(plan([proposal({ change })])).resolves.toEqual({ skipped: "invalid_change" });
  });

  it("refuses proposals over the line or byte limit, counting a separator per proposal", async () => {
    // 1 heading + 8 + 1 lines, plus the separator: 11 > 10.
    await expect(plan([proposal({ change: `## h\n${"- x\n".repeat(8)}- y` })])).resolves.toEqual({ skipped: "over_limit" });
    await expect(plan([proposal({ change: `## h\n- ${"x".repeat(400)}` })])).resolves.toEqual({ skipped: "over_limit" });
    await expect(plan([proposal({ change: `## h\n${"- x\n".repeat(7)}- y` })])).resolves.toHaveProperty("files");
  });

  it("skips a base file without a final newline, which no append could leave untouched", async () => {
    await expect(plan([proposal()], { "CLAUDE.md": { kind: "file", text: "# T" } })).resolves.toEqual({ skipped: "no_final_newline" });
  });

  it("refuses a base file that is not a regular text file", async () => {
    await expect(plan([proposal()], { "CLAUDE.md": { kind: "unsupported" } })).resolves.toEqual({ skipped: "unsupported_file" });
  });
});

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("GitKnowledgeWriter", () => {
  it("commits the files on a new branch whose parent is the base, without touching HEAD, the index, or the work tree", async () => {
    const repository = await repositoryWithBase();
    const base = (await git(repository, ["rev-parse", "HEAD"])).trim();
    await git(repository, ["switch", "-q", "-c", "aidd/work"]);
    await writeFile(join(repository, "work.txt"), "work\n");
    await git(repository, ["add", "work.txt"]);
    await git(repository, ["commit", "-q", "-m", "work"]);
    const workHead = (await git(repository, ["rev-parse", "HEAD"])).trim();
    const writer = new GitKnowledgeWriter();

    expect(await writer.readBaseFile({ cwd: repository, base, path: "CLAUDE.md" })).toEqual({ kind: "file", text: "# T\n" });
    expect(await writer.readBaseFile({ cwd: repository, base, path: "AGENTS.md" })).toEqual({ kind: "absent" });
    expect(await writer.readBaseFile({ cwd: repository, base, path: "link.md" })).toEqual({ kind: "unsupported" });
    expect(await writer.readBaseFile({ cwd: repository, base, path: "docs" })).toEqual({ kind: "unsupported" });

    await writer.writeBranch({
      cwd: repository, base, branch: "aidd/work-knowledge",
      files: [{ path: "CLAUDE.md", content: "# T\n- k\n" }, { path: "docs/agents/new.md", content: "## n\n" }], message: "m",
    });

    expect((await git(repository, ["rev-parse", "HEAD"])).trim()).toBe(workHead);
    expect((await git(repository, ["status", "--porcelain"])).trim()).toBe("");
    expect((await git(repository, ["rev-parse", "aidd/work-knowledge^"])).trim()).toBe(base);
    expect(await git(repository, ["diff", "--name-status", base, "aidd/work-knowledge"])).toBe("M\tCLAUDE.md\nA\tdocs/agents/new.md\n");
    expect(await git(repository, ["show", "aidd/work-knowledge:CLAUDE.md"])).toBe("# T\n- k\n");
    await expect(writer.writeBranch({ cwd: repository, base, branch: "aidd/work-knowledge", files: [], message: "m" })).rejects.toThrow();
  });
});

async function repositoryWithBase(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "aidd-knowledge-test-"));
  directories.push(repository);
  await git(repository, ["init", "-q", "-b", "main"]);
  await git(repository, ["config", "user.name", "t"]);
  await git(repository, ["config", "user.email", "t@example.test"]);
  await writeFile(join(repository, "CLAUDE.md"), "# T\n");
  await mkdir(join(repository, "docs"));
  await writeFile(join(repository, "docs", "x.md"), "x\n");
  await symlink("CLAUDE.md", join(repository, "link.md"));
  await git(repository, ["add", "."]);
  await git(repository, ["commit", "-q", "-m", "base"]);
  return repository;
}

function git(cwd: string, arguments_: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", arguments_, { cwd }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr || error.message));
      else resolve(stdout);
    });
  });
}
