import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// scripts/check-home-paths.sh is the CI check that keeps user names in home-directory paths out of tracked
// files. Each case runs on a throwaway git repository. The sample paths are assembled at runtime so that
// this file does not itself contain the shapes the check rejects.

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const checkScript = join(repositoryRoot, "scripts/check-home-paths.sh");

const macHome = (name: string) => ["", "Users", name, ""].join("/");
const linuxHome = (name: string) => ["", "home", name, ""].join("/");
const dashed = (name: string) => ["", "Users", name, ""].join("-");

let scratch = "";
let workspace = "";

function git(...args: string[]) {
  const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

function track(path: string, content: string) {
  mkdirSync(dirname(join(workspace, path)), { recursive: true });
  writeFileSync(join(workspace, path), content);
  git("add", "--", path);
}

function runCheck(root: string) {
  return spawnSync("bash", [checkScript], {
    encoding: "utf8",
    env: { ...process.env, AP_BUILD_CONTEXT: root },
  });
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "aidd-check-home-paths-"));
});

afterAll(() => {
  if (scratch.length > 0) rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  workspace = mkdtempSync(join(scratch, "workspace-"));
  git("init", "--quiet");
  track("README.md", "clean\n");
});

describe("scripts/check-home-paths.sh", () => {
  it("passes on the repository's tracked files", () => {
    const result = spawnSync("bash", [checkScript], { encoding: "utf8" });

    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ["a macOS home path", `cd ${macHome("alice")}workspace/repo\n`, macHome("alice")],
    ["a Linux home path", `cat ${linuxHome("bob42")}notes.txt\n`, linuxHome("bob42")],
    [
      "the dashed form of a Claude Code temporary directory",
      `SCRATCH=/private/tmp/claude-501/${dashed("carol")}workspace-repo/scratchpad\n`,
      dashed("carol").slice(0, -1),
    ],
    ["a name with a non-ASCII character", `${linuxHome("山田")}notes\n`, linuxHome("山田")],
    ["a name that starts with an underscore", `${linuxHome("_dave")}notes\n`, linuxHome("_dave")],
    // The dashed form cannot show where a name ends, so an allowed name at its start does not let it pass.
    ["a dashed name that starts with an allowed name", `${dashed("runner-smith")}workspace\n`, dashed("runner").slice(0, -1)],
  ])("fails on %s and names the file, line and match", (_name, content, match) => {
    track("docs/plan.md", `first line\n${content}`);

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`docs/plan.md:2:${match}`);
  });

  it("names the file when it is the only tracked file", () => {
    git("rm", "--quiet", "--cached", "README.md");
    track("only.md", `${macHome("alice")}\n`);

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`only.md:1:${macHome("alice")}`);
  });

  it("fails on a path inside a binary file", () => {
    track("data.bin", `bin\0${macHome("erin")}\n`);

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`data.bin:1:${macHome("erin")}`);
  });

  it("exits 2, not 0, outside a git work tree", () => {
    const result = runCheck(mkdtempSync(join(scratch, "not-a-repo-")));

    expect(result.status).toBe(2);
  });

  // The index is searched, so what the work tree hides from a work-tree search is still checked.
  it.each([
    ["deleted from the work tree", (path: string) => rmSync(join(workspace, path))],
    ["unreadable", (path: string) => chmodSync(join(workspace, path), 0o000)],
    ["marked skip-worktree", (path: string) => git("update-index", "--skip-worktree", "--", path)],
  ])("checks a tracked file that is %s", (_name, hide) => {
    track("docs/plan.md", `${macHome("alice")}\n`);
    hide("docs/plan.md");

    const result = runCheck(workspace);
    chmodSync(join(workspace, "docs"), 0o755);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`docs/plan.md:1:${macHome("alice")}`);
  });

  it("checks the target of a tracked symbolic link", () => {
    symlinkSync(`${macHome("alice")}x`, join(workspace, "link"));
    git("add", "--", "link");

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`link:1:${macHome("alice")}`);
  });

  it("keeps a file name with a tab or a newline intact", () => {
    track("a\tb.md", `${macHome("alice")}\n`);
    track("c\nd.md", `${macHome("runner")}\n`);

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`a\tb.md:1:${macHome("alice")}`);
    expect(result.stderr).not.toContain("d.md:");
  });

  it.each([
    ["a masked name", `${macHome("<USER>")}workspace and ${dashed("<USER>")}workspace\n`],
    ["a shell variable", `${linuxHome("$USER")}notes and ${macHome("${USER}")}notes\n`],
    ["a masked Japanese name", `${linuxHome("<名前>")}notes\n`],
    ["a tilde path", "cd ~/workspace/repo\n"],
    ["a placeholder or runner-image account", `${linuxHome("user")} ${macHome("runner")} ${linuxHome("workflow")}\n`],
  ])("passes on %s", (_name, content) => {
    track("docs/plan.md", content);

    const result = runCheck(workspace);

    expect(result.status, result.stderr).toBe(0);
  });

  it("ignores untracked files and the vendored superpowers copy", () => {
    writeFileSync(join(workspace, "untracked.md"), `${macHome("alice")}\n`);
    track("image/vendor/superpowers/docs/plan.md", `${macHome("upstream")}repo\n`);

    const result = runCheck(workspace);

    expect(result.status, result.stderr).toBe(0);
  });
});
