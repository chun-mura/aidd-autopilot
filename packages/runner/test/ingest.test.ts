import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, stat, symlink, link, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitPathProblem, ingestRun, type IngestOptions, type IngestReport } from "../src/ingest.js";
import { FIXTURE_BRANCH, produceRun, readReport, sha256, writeManifest, writeResult } from "./support/ingest-fixture.js";
import { removeDirectories } from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => removeDirectories(roots));

const MiB = 1024 * 1024;

function optionsFor(run: { inputDirectory: string; outputDirectory: string; base: string }, extra: Partial<IngestOptions> = {}): IngestOptions {
  return {
    inputDirectory: run.inputDirectory,
    outputDirectory: run.outputDirectory,
    base: run.base,
    branch: FIXTURE_BRANCH,
    ...extra,
  };
}

async function expectReject(
  run: { inputDirectory: string; outputDirectory: string; base: string },
  extra: Partial<IngestOptions> = {},
): Promise<IngestReport> {
  const report = await ingestRun(optionsFor(run, extra));
  expect(report.verdict).toBe("reject");
  // A rejected run writes only the report.
  expect(await readdir(run.outputDirectory)).toEqual(["ingest-report.json"]);
  return report;
}

function reasonsOf(report: IngestReport): string[] {
  return report.reasons;
}

describe("ingestRun", () => {
  it("accepts a valid run, copies only verified files with 0600 mode, and writes an accept report", async () => {
    const run = await produceRun({ roots });

    const report = await ingestRun(optionsFor(run));

    expect(report.verdict).toBe("accept");
    expect(report.reasons).toEqual([]);
    expect(report.tip).toBe(run.tip);
    expect(report.counts.commits).toBe(1);
    expect((await readdir(run.outputDirectory)).sort()).toEqual(
      [
        "branch.bundle",
        "events.ndjson",
        "ingest-report.json",
        (await readdir(run.inputDirectory)).find((name) => name.startsWith("manifest.")),
        "result.json",
      ].sort(),
    );
    expect((await stat(join(run.outputDirectory, "branch.bundle"))).mode & 0o777).toBe(0o600);
    expect(await readReport(run.outputDirectory)).toMatchObject({ verdict: "accept", tip: run.tip });
  });

  it("reports the high-risk path rules that any commit touched, including a path a later commit removed", async () => {
    const run = await produceRun({
      roots,
      branchFiles: { "src/auth/login.ts": "code\n", "README.md": "docs\n" },
      branchSteps: [{ path: "db/migrations/001.sql", contents: "create table t;\n" }, { path: "db/migrations/001.sql", remove: true }],
    });

    const report = await ingestRun(optionsFor(run, { highRiskPaths: ["src/auth/**", "**/migrations/**", "infra/**"] }));

    expect(report.verdict).toBe("accept");
    expect(report.risk_path_matches).toEqual(["src/auth/**", "**/migrations/**"]);
    expect(await readReport(run.outputDirectory)).toMatchObject({ risk_path_matches: ["src/auth/**", "**/migrations/**"] });
  });

  it("reports no risk path match without declared rules or without a bundle", async () => {
    const withBranch = await produceRun({ roots, branchFiles: { "src/auth/login.ts": "code\n" } });
    expect((await ingestRun(optionsFor(withBranch))).risk_path_matches).toEqual([]);

    const blocked = await produceRun({ roots, status: "blocked", omitBundle: true });
    expect((await ingestRun(optionsFor(blocked, { highRiskPaths: ["**"] }))).risk_path_matches).toEqual([]);
  });

  it("accepts a blocked run that has no bundle when the manifest omits it", async () => {
    const run = await produceRun({ roots, status: "blocked", omitBundle: true });

    const report = await ingestRun(optionsFor(run));

    expect(report.verdict).toBe("accept");
    expect(report.tip).toBeNull();
  });

  it("rejects a symlink entry", async () => {
    const run = await produceRun({ roots });
    await symlink(join(run.inputDirectory, "events.ndjson"), join(run.inputDirectory, "extra-link"));

    expect(reasonsOf(await expectReject(run))).toContain("symlink:extra-link");
  });

  it("rejects a hard link (nlink > 1)", async () => {
    const run = await produceRun({ roots });
    await link(join(run.inputDirectory, "events.ndjson"), join(run.inputDirectory, "alias.ndjson"));

    const reasons = reasonsOf(await expectReject(run));
    expect(reasons).toContain("hardlink:alias.ndjson");
    expect(reasons).toContain("hardlink:events.ndjson");
  });

  it("rejects a FIFO without opening it", async () => {
    const run = await produceRun({ roots });
    execFileSync("mkfifo", [join(run.inputDirectory, "pipe")]);

    expect(reasonsOf(await expectReject(run))).toContain("special-file:pipe");
  });

  it("rejects a subdirectory in the output root", async () => {
    const run = await produceRun({ roots });
    await mkdir(join(run.inputDirectory, "nested"));

    expect(reasonsOf(await expectReject(run))).toContain("unexpected-directory:nested");
  });

  it("rejects manifest names that escape the directory", async () => {
    const run = await produceRun({ roots });
    const manifest = await writeManifest(run.inputDirectory, { "events.ndjson": sha256(await readFile(join(run.inputDirectory, "events.ndjson"))), "../escape.txt": "0".repeat(64) });
    await writeResult(run.inputDirectory, { file: manifest.file, sha256: manifest.sha256 }, "succeeded");

    expect(reasonsOf(await expectReject(run))).toContain("path-escape");
  });

  it("rejects absolute and nested manifest names", async () => {
    const run = await produceRun({ roots });
    const manifest = await writeManifest(run.inputDirectory, { "events.ndjson": sha256(await readFile(join(run.inputDirectory, "events.ndjson"))), "/etc/passwd": "0".repeat(64), "a/b.txt": "0".repeat(64) });
    await writeResult(run.inputDirectory, { file: manifest.file, sha256: manifest.sha256 }, "succeeded");

    expect(reasonsOf(await expectReject(run))).toContain("path-escape");
  });

  it("rejects more files than the file-count limit before reading them", async () => {
    const run = await produceRun({ roots });
    for (let index = 0; index < 10_000; index += 1) {
      await writeFile(join(run.inputDirectory, `tiny-${index}.txt`), "x");
    }

    const report = await expectReject(run, { limits: { maxFiles: 100 } });

    expect(reasonsOf(report)).toEqual(["too-many-files"]);
  }, 60_000);

  it("rejects a single file over the per-file byte limit", async () => {
    const run = await produceRun({ roots });
    await writeFile(join(run.inputDirectory, "events.ndjson"), "x".repeat(2000));

    expect(reasonsOf(await expectReject(run, { limits: { maxFileBytes: 1000 } }))).toContain("too-large:events.ndjson");
  });

  it("rejects when the total bytes exceed the limit", async () => {
    const run = await produceRun({ roots });

    expect(reasonsOf(await expectReject(run, { limits: { maxTotalBytes: 100 } }))).toContain("total-too-large");
  });

  it("rejects a result.json larger than the JSON byte limit", async () => {
    const run = await produceRun({ roots });

    expect(reasonsOf(await expectReject(run, { limits: { maxJsonBytes: 50 } }))).toContain("too-large:result.json");
  });

  it("rejects malformed result JSON", async () => {
    const run = await produceRun({ roots });
    await writeFile(join(run.inputDirectory, "result.json"), "{\"schema_version\":");

    expect(reasonsOf(await expectReject(run))).toContain("invalid-json:result.json");
  });

  it("rejects JSON nested deeper than the depth limit", async () => {
    const run = await produceRun({ roots });
    await writeFile(join(run.inputDirectory, "result.json"), `${"[".repeat(200)}${"]".repeat(200)}`);

    expect(reasonsOf(await expectReject(run, { limits: { maxJsonDepth: 32 } }))).toContain("json-too-deep:result.json");
  });

  it("rejects a result that fails the run result schema", async () => {
    const run = await produceRun({ roots });
    await writeFile(join(run.inputDirectory, "result.json"), JSON.stringify({ schema_version: 1, status: "succeeded" }));

    expect(reasonsOf(await expectReject(run))).toContain("invalid-result");
  });

  it("rejects an event line that fails the run event schema", async () => {
    const run = await produceRun({ roots, events: [JSON.stringify({ schema_version: 1, type: "made_up" })] });

    expect(reasonsOf(await expectReject(run))).toContain("invalid-event:events.ndjson");
  });

  it("rejects an events file that is not JSON lines", async () => {
    const run = await produceRun({ roots, events: ["not json"] });

    expect(reasonsOf(await expectReject(run))).toContain("invalid-json:events.ndjson");
  });

  it("rejects a file whose bytes differ from the manifest digest", async () => {
    const run = await produceRun({ roots });
    await writeFile(join(run.inputDirectory, "events.ndjson"), "tampered\n");

    expect(reasonsOf(await expectReject(run))).toContain("digest-mismatch:events.ndjson");
  });

  it("rejects an extra file that the manifest does not list", async () => {
    const run = await produceRun({ roots });
    await writeFile(join(run.inputDirectory, "extra.txt"), "smuggled\n");

    expect(reasonsOf(await expectReject(run))).toContain("unexpected-file:extra.txt");
  });

  it("rejects a manifest whose digest does not match result.json's reference", async () => {
    const run = await produceRun({ roots });
    const current = JSON.parse(await readFile(join(run.inputDirectory, "result.json"), "utf8")) as { manifest: { file: string } };
    await writeFile(join(run.inputDirectory, current.manifest.file), "{\"schema_version\":1,\"artifacts\":{}}\n");

    expect(reasonsOf(await expectReject(run))).toContain(`digest-mismatch:${current.manifest.file}`);
  });

  it("rejects a succeeded run whose bundle is missing", async () => {
    const run = await produceRun({ roots, omitBundle: true });

    expect(reasonsOf(await expectReject(run))).toContain("bundle-missing");
  });

  it("accepts a no_changes run without a bundle and rejects one that carries a bundle", async () => {
    const empty = await produceRun({ roots, status: "no_changes", omitBundle: true });
    expect(await ingestRun(optionsFor(empty))).toMatchObject({ verdict: "accept", status: "no_changes", tip: null });

    const withBundle = await produceRun({ roots, status: "no_changes" });
    expect(reasonsOf(await expectReject(withBundle))).toContain("bundle-unexpected");
  });

  describe("split_proposed", () => {
    const doc = "docs/design/large.md";
    const split = { status: "split_proposed" as const, resultArtifacts: { doc_path: doc } };

    it("accepts a branch that only adds the named design document", async () => {
      const run = await produceRun({ roots, ...split, branchFiles: { [doc]: "design\n" } });

      const report = await ingestRun(optionsFor(run));

      expect(report).toMatchObject({ verdict: "accept", reasons: [] });
    });

    it.each([
      ["commits code with the design document", { [doc]: "design\n", "src/feature.ts": "code\n" }, doc],
      ["only changes code", { "src/feature.ts": "code\n" }, doc],
      ["adds a document outside docs/design/", { "docs/large.md": "design\n" }, "docs/large.md"],
      ["adds a different document than it names", { "docs/design/other.md": "design\n" }, doc],
      ["modifies an existing document", { "docs/design/base.md": "changed\n" }, "docs/design/base.md"],
    ])("rejects a branch that %s", async (_description, branchFiles, docPath) => {
      const run = await produceRun({
        roots,
        status: "split_proposed",
        resultArtifacts: { doc_path: docPath },
        baseFiles: { "docs/design/base.md": "base\n" },
        branchFiles,
      });

      expect(reasonsOf(await expectReject(run))).toContain("split-not-design-only");
    });

    it("rejects code added in one commit and removed in a later one", async () => {
      const run = await produceRun({
        roots,
        ...split,
        branchFiles: { "src/feature.ts": "code\n", [doc]: "design\n" },
        branchSteps: [{ path: "src/feature.ts", remove: true }],
      });

      expect(reasonsOf(await expectReject(run))).toContain("split-not-design-only");
    });

    it("rejects code commits that a replacement ref disguises as the design document", async () => {
      const run = await produceRun({
        roots,
        ...split,
        branchFiles: { "src/feature.ts": "code\n", [doc]: "design\n" },
        replaceTipWithOnly: doc,
      });

      expect(reasonsOf(await expectReject(run))).toContain("split-not-design-only");
    });
  });

  it("rejects a split_proposed run whose bundle is missing", async () => {
    const run = await produceRun({ roots, status: "split_proposed", omitBundle: true });

    expect(reasonsOf(await expectReject(run))).toContain("bundle-missing");
  });

  it("rejects a bundle that is not a valid git bundle", async () => {
    const run = await produceRun({ roots, corruptBundle: true });

    expect(reasonsOf(await expectReject(run))).toContain("bundle-invalid");
  });

  it("rejects a bundle whose branch has zero commits after base", async () => {
    const run = await produceRun({ roots, branchFiles: {} });

    expect(reasonsOf(await expectReject(run))).toContain("zero-commits");
  });

  it("rejects a base that is not an ancestor of the bundle tip", async () => {
    const run = await produceRun({ roots });

    expect(reasonsOf(await expectReject(run, { base: "1".repeat(40) }))).toContain("not-descendant");
  });

  it("rejects a change to an auto-executed workflow file", async () => {
    const run = await produceRun({ roots, branchFiles: { ".github/workflows/ci.yml": "on: push\n" } });

    expect(reasonsOf(await expectReject(run))).toContain("auto-exec-path:.github/workflows/ci.yml");
  });

  it("rejects a symbolic link committed on the branch, whatever its target", async () => {
    const run = await produceRun({ roots, branchSymlinks: { "leak": "/etc/passwd" } });

    expect(reasonsOf(await expectReject(run))).toContain("symlink:leak");
  });

  it("rejects a symbolic link that points at the output volume", async () => {
    const run = await produceRun({ roots, branchSymlinks: { "out-link": "/run/aidd-output" } });

    expect(reasonsOf(await expectReject(run))).toContain("symlink:out-link");
  });

  it("rejects a symbolic link that a later commit removes again (the final diff is clean)", async () => {
    const run = await produceRun({
      roots,
      branchSteps: [{ path: "leak", symlink: "/etc/passwd" }, { path: "leak", remove: true }],
    });

    expect(reasonsOf(await expectReject(run))).toContain("symlink:leak");
  });

  it("rejects an auto-executed workflow file that a later commit removes again (the final diff is clean)", async () => {
    const run = await produceRun({
      roots,
      branchSteps: [{ path: ".github/workflows/ci.yml", contents: "on: push\n" }, { path: ".github/workflows/ci.yml", remove: true }],
    });

    expect(reasonsOf(await expectReject(run))).toContain("auto-exec-path:.github/workflows/ci.yml");
  });

  it("rejects a regular file that a later commit replaces with a symbolic link (type change)", async () => {
    const run = await produceRun({
      roots,
      branchSteps: [{ path: "notes.txt", contents: "plain\n" }, { path: "notes.txt", symlink: "/etc/passwd" }],
    });

    expect(reasonsOf(await expectReject(run))).toContain("symlink:notes.txt");
  });

  it("rejects a file renamed to a symbolic link in one commit", async () => {
    const run = await produceRun({
      roots,
      branchSteps: [{ path: "plain.txt", contents: "plain\n" }, { path: "plain.txt", renameTo: "link.txt", symlink: "/etc/passwd" }],
    });

    expect(reasonsOf(await expectReject(run))).toContain("symlink:link.txt");
  });

  it.each([
    ["..", "a top-level `..` entry"],
    [".git", "a top-level `.git` entry"],
    [".GIT", "a `.GIT` entry, which a case-insensitive checkout would treat as the git directory"],
    [".git.", "a trailing dot that NTFS strips to `.git`"],
    [".git ", "a trailing space that NTFS strips to `.git`"],
  ])("rejects a tree crafted with %s (%s)", async (name) => {
    const run = await produceRun({ roots, rawTreeNames: [name] });

    // Refused either by fetch-time fsck (bundle-invalid, where git applies it) or by the path rule. Which one
    // fires depends on the git build, so the path rule is pinned separately by the gitPathProblem table.
    const reasons = reasonsOf(await expectReject(run));
    expect(reasons).toHaveLength(1);
    expect(["bundle-invalid", `path-escape:${name}`]).toContain(reasons[0]);
  });

  it("rejects a tree entry with a backslash, which git fsck accepts, through the path rule", async () => {
    const run = await produceRun({ roots, rawTreeNames: ["a\\b"] });

    expect(reasonsOf(await expectReject(run))).toEqual(["path-escape:a\\b"]);
  });

  it.each([
    ["", "an empty path"],
    ["/etc/passwd", "an absolute path"],
    ["a/../b", "a `..` component"],
    ["a//b", "an empty component"],
    ["./a", "a `.` component"],
    ["a/.git/config", "a `.git` component below the top level"],
    ["a/.Git./x", "a `.Git.` component, which folds to `.git` on NTFS"],
    ["a\\b", "a backslash"],
    ["a\0b", "a NUL byte"],
  ])("refuses the path %j (%s)", (path) => {
    expect(gitPathProblem(path)).toBe(`path-escape:${path}`);
  });

  it.each([".gitignore", "..hidden", "a/.github/x.yml", "dot.git-notes", "a/b.git/c"])("allows the path %j", (path) => {
    expect(gitPathProblem(path)).toBeUndefined();
  });

  it("accepts ordinary names that only resemble dot components", async () => {
    const run = await produceRun({ roots, rawTreeNames: [".gitignore", "..hidden", "dot.git-notes"] });

    const report = await ingestRun(optionsFor(run));

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("accept");
  });

  it("rejects auto-executed paths case-insensitively and for every default pattern", async () => {
    const run = await produceRun({
      roots,
      branchFiles: { ".GitHub/Actions/x.yml": "a\n", ".gitmodules": "[submodule]\n", ".envrc": "export A=1\n", ".vscode/tasks.json": "{}\n" },
    });

    const reasons = reasonsOf(await expectReject(run));
    expect(reasons).toContain("auto-exec-path:.GitHub/Actions/x.yml");
    expect(reasons).toContain("auto-exec-path:.gitmodules");
    expect(reasons).toContain("auto-exec-path:.envrc");
    expect(reasons).toContain("auto-exec-path:.vscode/tasks.json");
  });

  it("rejects Claude Code project configuration and local git hook managers", async () => {
    const run = await produceRun({
      roots,
      branchFiles: {
        ".claude/settings.json": "{}\n",
        ".claude/commands/x.md": "x\n",
        ".claude/agents/x.md": "x\n",
        ".claude/skills/x/SKILL.md": "x\n",
        ".claude/hooks/x.sh": "x\n",
        ".mcp.json": "{}\n",
        ".githooks/pre-commit": "x\n",
        ".pre-commit-config.yaml": "repos: []\n",
        "lefthook.yml": "x\n",
        ".lefthook.yml": "x\n",
        ".devcontainer.json": "{}\n",
      },
    });

    const reasons = reasonsOf(await expectReject(run));
    for (const path of [
      ".claude/settings.json",
      ".claude/commands/x.md",
      ".claude/agents/x.md",
      ".claude/skills/x/SKILL.md",
      ".claude/hooks/x.sh",
      ".mcp.json",
      ".githooks/pre-commit",
      ".pre-commit-config.yaml",
      "lefthook.yml",
      ".lefthook.yml",
      ".devcontainer.json",
    ]) {
      expect(reasons).toContain(`auto-exec-path:${path}`);
    }
  });

  it("rejects Claude Code configuration and direnv files in nested directories", async () => {
    const run = await produceRun({
      roots,
      branchFiles: {
        "packages/x/.claude/settings.json": "{}\n",
        "apps/y/.mcp.json": "{}\n",
        "packages/x/.envrc": "export A=1\n",
        "packages/x/.vscode/tasks.json": "{}\n",
      },
    });

    const reasons = reasonsOf(await expectReject(run));
    expect(reasons).toContain("auto-exec-path:packages/x/.claude/settings.json");
    expect(reasons).toContain("auto-exec-path:apps/y/.mcp.json");
    expect(reasons).toContain("auto-exec-path:packages/x/.envrc");
    // Patterns without the **/ prefix stay anchored at the repository root.
    expect(reasons).not.toContain("auto-exec-path:packages/x/.vscode/tasks.json");
  });

  it("accepts a change to instruction documents that Claude Code only reads", async () => {
    const run = await produceRun({
      roots,
      branchFiles: {
        "CLAUDE.md": "x\n",
        "AGENTS.md": "x\n",
        "packages/x/CLAUDE.md": "x\n",
        "docs/.claude-notes.md": "x\n",
        "docs/x.mcp.json": "{}\n",
      },
    });

    const report = await ingestRun(optionsFor(run));

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("accept");
  });

  it("rejects a change to the repository config but not to other files under .aidd", async () => {
    const run = await produceRun({ roots, branchFiles: { ".aidd/autopilot.json": "{}\n" } });
    expect(reasonsOf(await expectReject(run))).toContain("auto-exec-path:.aidd/autopilot.json");

    const other = await produceRun({ roots, branchFiles: { ".aidd/notes.md": "x\n" } });
    expect((await ingestRun(optionsFor(other))).verdict).toBe("accept");
  });

  it("uses configured auto-executed patterns instead of the defaults when given", async () => {
    const run = await produceRun({ roots, branchFiles: { ".github/workflows/ci.yml": "on: push\n" } });

    const report = await ingestRun(optionsFor(run, { limits: { autoExecPaths: ["docs/**"] } }));

    expect(report.verdict).toBe("accept");
  });

  it("rejects a bundle whose history expands beyond the total limit (compression bomb)", async () => {
    const run = await produceRun({ roots, branchFiles: { "big.bin": Buffer.alloc(20 * MiB) } });
    const bundleSize = (await stat(join(run.inputDirectory, "branch.bundle"))).size;
    expect(bundleSize).toBeLessThan(100 * 1024);

    const report = await expectReject(run, { limits: { maxTotalBytes: 8 * MiB } });

    expect(reasonsOf(report)).toContain("total-too-large");
  }, 120_000);

  it("accepts a branch whose history below base is larger than the total limit (only base..tip counts)", async () => {
    // The bundle carries the full history, so the 3 MiB already on main must not count against the branch.
    const run = await produceRun({ roots, baseFiles: { "vendor/large.bin": Buffer.alloc(3 * MiB, 7) } });

    const report = await ingestRun(optionsFor(run, { limits: { maxTotalBytes: 1 * MiB } }));

    expect(report.verdict).toBe("accept");
    expect(report.reasons).toEqual([]);
  }, 120_000);

  it("rejects a bundle over the bundle size cap even when every other limit is satisfied", async () => {
    const run = await produceRun({ roots });

    expect(reasonsOf(await expectReject(run, { limits: { maxBundleBytes: 64 } }))).toContain("too-large:branch.bundle");
  });

  it("applies the bundle size cap instead of the per-file limit to the bundle", async () => {
    // A 4 KB random branch file gives a bundle larger than the per-file limit below and no larger than the bundle cap.
    const run = await produceRun({ roots, branchFiles: { "data/random.bin": randomBytes(4000) } });
    const bundleSize = (await stat(join(run.inputDirectory, "branch.bundle"))).size;
    expect(bundleSize).toBeGreaterThan(1000);

    const report = await ingestRun(optionsFor(run, { limits: { maxFileBytes: 1000, maxBundleBytes: 10 * MiB } }));

    expect(report.verdict).toBe("accept");
  });

  it("does not count the bundle file against the total limit for the other files", async () => {
    // Incompressible history below base makes the bundle file large, but base..tip expands to little.
    const run = await produceRun({ roots, baseFiles: { "vendor/random.bin": randomBytes(8000) } });

    const report = await ingestRun(optionsFor(run, { limits: { maxTotalBytes: 2000, maxBundleBytes: 10 * MiB } }));

    expect(report.verdict).toBe("accept");
  });

  it("rejects a run that exceeds the wall-clock budget", async () => {
    const run = await produceRun({ roots });

    const report = await expectReject(run, { limits: { wallClockMs: 1 } });

    expect(reasonsOf(report)).toContain("timeout");
  });

  it("rejects a result whose branch differs from the requested branch", async () => {
    const run = await produceRun({ roots });
    const report = await expectReject(run, { branch: "aidd/other" });

    expect(reasonsOf(report)).toEqual(["branch-mismatch"]);
  });
});

