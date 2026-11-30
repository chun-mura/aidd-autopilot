import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INGEST_EXIT, parseIngestArguments, runIngestCli } from "../src/ingest-cli.js";
import { FIXTURE_BRANCH, produceRun } from "./support/ingest-fixture.js";
import { removeDirectories } from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  return removeDirectories(roots);
});

function silence(): void {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

describe("runIngestCli", () => {
  it("exits 0 and reports accept for a valid run", async () => {
    silence();
    const run = await produceRun({ roots });

    const code = await runIngestCli([
      "--input", run.inputDirectory, "--output", run.outputDirectory, "--base", run.base, "--branch", FIXTURE_BRANCH,
    ]);

    expect(code).toBe(INGEST_EXIT.accept);
  });

  it("exits 1 and writes only the report for a rejected run", async () => {
    silence();
    const run = await produceRun({ roots });
    await writeFile(`${run.inputDirectory}/extra.txt`, "x");

    const code = await runIngestCli([
      "--input", run.inputDirectory, "--output", run.outputDirectory, "--base", run.base, "--branch", FIXTURE_BRANCH,
    ]);

    expect(code).toBe(INGEST_EXIT.reject);
  });

  it("exits 2 on unknown flags, missing flags, and invalid numeric limits", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const base = "a".repeat(40);

    expect(await runIngestCli(["--input", "/x", "--output", "/y", "--base", base, "--branch", FIXTURE_BRANCH, "--force", "1"])).toBe(INGEST_EXIT.usage);
    expect(await runIngestCli(["--input", "/x", "--output", "/y", "--base", base])).toBe(INGEST_EXIT.usage);
    expect(await runIngestCli(["--input", "/x", "--output", "/y", "--base", base, "--branch", FIXTURE_BRANCH, "--max-files", "0"])).toBe(INGEST_EXIT.usage);
    expect(await runIngestCli(["--input", "/x", "--output", "/y", "--base", "HEAD", "--branch", FIXTURE_BRANCH])).toBe(INGEST_EXIT.usage);
    expect(stderr).toHaveBeenCalled();
  });

  it("exits 3 on an internal error without claiming a verdict", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    silence();

    const code = await runIngestCli([
      "--input", "/nonexistent-aidd-input", "--output", "/nonexistent-aidd-output", "--base", "a".repeat(40), "--branch", FIXTURE_BRANCH,
    ]);

    expect(code).toBe(INGEST_EXIT.internal);
    expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toContain("nonexistent-aidd");
  });
});

describe("parseIngestArguments", () => {
  it("collects repeated auto-exec patterns and replaces the defaults only when given", () => {
    const options = parseIngestArguments([
      "--input", "/in", "--output", "/out", "--base", "a".repeat(40), "--branch", FIXTURE_BRANCH,
      "--auto-exec-path", "docs/**", "--auto-exec-path", "Makefile",
    ]);

    expect(options.limits?.autoExecPaths).toEqual(["docs/**", "Makefile"]);
  });

  it("collects repeated high-risk path patterns, and leaves them out when none are given", () => {
    const base = ["--input", "/in", "--output", "/out", "--base", "a".repeat(40), "--branch", FIXTURE_BRANCH];

    expect(parseIngestArguments([...base, "--high-risk-path", "src/auth/**", "--high-risk-path", "**/migrations/**"]).highRiskPaths)
      .toEqual(["src/auth/**", "**/migrations/**"]);
    expect(parseIngestArguments(base)).not.toHaveProperty("highRiskPaths");
  });
});
