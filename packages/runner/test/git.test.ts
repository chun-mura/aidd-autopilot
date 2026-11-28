import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitCommandError, isAllowedBranch, isObjectId, runGit } from "../src/git.js";
import {
  installGitShim,
  makeRepository,
  readShimLog,
  removeDirectories,
  temporaryDirectory,
} from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => removeDirectories(roots));

describe("runGit", () => {
  it("runs with the hardened environment and hook/fsmonitor overrides", async () => {
    const directory = await temporaryDirectory(roots);
    await makeRepository(directory);
    const shim = await installGitShim(directory);

    await runGit(["rev-parse", "HEAD"], { cwd: directory, timeoutMs: 10_000, path: shim.PATH });

    const log = await readShimLog(shim.logPath);
    expect(log).toContain("ARGV\t-c\tcore.hooksPath=/dev/null\t-c\tcore.fsmonitor=false\trev-parse\tHEAD");
    expect(log).toContain("ENV\tGIT_CONFIG_NOSYSTEM=1");
    expect(log).toContain("ENV\tGIT_CONFIG_GLOBAL=/dev/null");
    expect(log).toContain("ENV\tGIT_TERMINAL_PROMPT=0");
  });

  it("does not forward ambient GIT_* variables from the parent process", async () => {
    const directory = await temporaryDirectory(roots);
    await makeRepository(directory);
    const shim = await installGitShim(directory);
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = join(directory, "not-a-repo");
    try {
      await runGit(["rev-parse", "HEAD"], { cwd: directory, timeoutMs: 10_000, path: shim.PATH });
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }

    expect(await readShimLog(shim.logPath)).not.toContain("GIT_DIR=");
  });

  it("kills a git process that exceeds its timeout", async () => {
    const directory = await temporaryDirectory(roots);
    await makeRepository(directory);
    const shim = await installGitShim(directory, { sleepSeconds: 5 });

    const error = await runGit(["rev-parse", "HEAD"], { cwd: directory, timeoutMs: 200, path: shim.PATH })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitCommandError);
    expect((error as GitCommandError).kind).toBe("timeout");
  });

  it("reports a non-zero exit as a failure without echoing stderr", async () => {
    const directory = await temporaryDirectory(roots);
    await makeRepository(directory);

    const error = await runGit(["rev-parse", "--verify", "refs/heads/nope"], { cwd: directory, timeoutMs: 10_000 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitCommandError);
    expect((error as GitCommandError).kind).toBe("failed");
  });

  it("returns an accepted non-zero exit code instead of throwing", async () => {
    const directory = await temporaryDirectory(roots);
    const { base } = await makeRepository(directory);

    const result = await runGit(["merge-base", "--is-ancestor", base, base], {
      cwd: directory,
      timeoutMs: 10_000,
      allowedExitCodes: [0, 1],
    });

    expect(result.exitCode).toBe(0);
  });
});

describe("validators", () => {
  it("accepts only full lowercase object ids", () => {
    expect(isObjectId("a".repeat(40))).toBe(true);
    expect(isObjectId("a".repeat(64))).toBe(true);
    expect(isObjectId("a".repeat(39))).toBe(false);
    expect(isObjectId("A".repeat(40))).toBe(false);
    expect(isObjectId(`${"a".repeat(39)} `)).toBe(false);
  });

  it("allows only aidd/ branches without traversal", () => {
    expect(isAllowedBranch("aidd/issue-12")).toBe(true);
    expect(isAllowedBranch("aidd/feature.x/y_z-1")).toBe(true);
    expect(isAllowedBranch("main")).toBe(false);
    expect(isAllowedBranch("refs/tags/v1")).toBe(false);
    expect(isAllowedBranch("feature/x")).toBe(false);
    expect(isAllowedBranch("aidd/")).toBe(false);
    expect(isAllowedBranch("aidd/../main")).toBe(false);
    expect(isAllowedBranch("aidd/x y")).toBe(false);
  });
});
