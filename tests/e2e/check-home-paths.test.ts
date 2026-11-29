import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
      dashed("carol"),
    ],
  ])("fails on %s and names the file, line and match", (_name, content, match) => {
    track("docs/plan.md", `first line\n${content}`);

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`docs/plan.md:2:${match}`);
  });

  it.each([
    ["a masked name", `${macHome("<USER>")}workspace and ${dashed("<USER>")}workspace\n`],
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
