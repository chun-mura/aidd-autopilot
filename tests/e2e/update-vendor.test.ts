import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

// scripts/update-vendor.sh raises one vendored pin. The upstream is a local fixture repository, reached
// through git's insteadOf rewrite of the https URL recorded in LOCK.json, so the script keeps its
// https-only repository check. Commit C carries an eol attribute; the export must still be the commit's
// exact bytes, because the vendor tree is compared with the commit's Git tree.

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const updateScript = join(repositoryRoot, "scripts/update-vendor.sh");
const libScript = join(repositoryRoot, "scripts/lib/vendor.sh");
const REMOTE_URL = "https://example.invalid/demo.git";
const IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

let scratch = "";
let upstream = "";
let emptyTree = "";
let commitA = "";
let commitB = "";
let commitC = "";
let commitD = "";
let commitE = "";
let fakeRoot = "";
let workspace = "";

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...IDENTITY, ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function commitAll(message: string): string {
  git(upstream, ["add", "--all"]);
  git(upstream, ["commit", "-q", "-m", message]);
  return git(upstream, ["rev-parse", "HEAD"]);
}

function writeUpstreamFile(path: string, contents: string): void {
  const absolute = join(upstream, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, contents);
}

function manifest(name: string, version: string): string {
  return JSON.stringify({ name, version, description: "fixture" }, null, 2) + "\n";
}

// Exports a commit as raw blobs, the same way the script does.
function exportCommit(sha: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  const index = join(scratch, `index-${sha}-${Math.random().toString(36).slice(2)}`);
  git(upstream, ["read-tree", sha], { GIT_INDEX_FILE: index });
  git(
    upstream,
    ["-c", "core.autocrlf=false", "-c", "core.attributesfile=/dev/null", "checkout-index", "--all", `--prefix=${destination}/`],
    { GIT_INDEX_FILE: index, GIT_ATTR_SOURCE: emptyTree },
  );
}

function vendorTree(directory: string): string {
  const result = spawnSync("bash", ["-c", 'source "$1"; vendor_git_tree "$2"', "_", libScript, directory], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`vendor_git_tree failed: ${result.stderr}`);
  return result.stdout.trim();
}

function seedWorkspace(directory: string, sha: string, version: string): void {
  const vendorRoot = join(directory, "image/vendor");
  mkdirSync(join(vendorRoot, "provenance"), { recursive: true });
  exportCommit(sha, join(vendorRoot, "demo"));
  writeFileSync(join(vendorRoot, "provenance/demo.commit"), git(upstream, ["cat-file", "commit", sha]) + "\n");
  const lock = {
    schema_version: 2,
    sources: [
      {
        name: "demo",
        repository: REMOTE_URL,
        commit: sha,
        git_tree: git(upstream, ["rev-parse", `${sha}^{tree}`]),
        commit_object: "provenance/demo.commit",
        version,
        directory: "demo",
      },
    ],
  };
  writeFileSync(join(vendorRoot, "LOCK.json"), JSON.stringify(lock, null, 2) + "\n");
}

// Every file under the image/vendor tree, keyed by relative path, so a test can prove nothing changed.
function snapshot(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const absolute = join(current, entry);
      if (statSync(absolute).isDirectory()) walk(absolute);
      else files[relative(directory, absolute)] = readFileSync(absolute).toString("base64");
    }
  };
  walk(directory);
  return files;
}

// Copies the scripts into a scratch repository root, with the updater text transformed. Only the copy
// is changed; the real scripts are never touched. Returns the copied updater's path.
function makeFaultCopy(name: string, transform: (text: string) => string): string {
  const root = join(scratch, name);
  mkdirSync(join(root, "scripts/lib"), { recursive: true });
  const original = readFileSync(updateScript, "utf8");
  const faulty = transform(original);
  if (faulty === original) throw new Error(`fault injection did not apply to ${name}`);
  writeFileSync(join(root, "scripts/update-vendor.sh"), faulty);
  cpSync(libScript, join(root, "scripts/lib/vendor.sh"));
  cpSync(join(repositoryRoot, ".gitignore"), join(root, ".gitignore"));
  return join(root, "scripts/update-vendor.sh");
}

function runUpdate(args: string[], script = updateScript) {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...IDENTITY,
      AP_BUILD_CONTEXT: workspace,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
      GIT_CONFIG_VALUE_0: REMOTE_URL,
    },
  });
}

function readLock(): { sources: Array<Record<string, string>> } {
  return JSON.parse(readFileSync(join(workspace, "image/vendor/LOCK.json"), "utf8"));
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "aidd-update-vendor-test-"));
  upstream = join(scratch, "upstream");
  mkdirSync(upstream);
  git(upstream, ["init", "-q", "-b", "main"]);
  emptyTree = git(upstream, ["hash-object", "-t", "tree", "-w", "/dev/null"]);

  writeUpstreamFile(".claude-plugin/plugin.json", manifest("demo", "1.0.0"));
  writeUpstreamFile("skills/alpha.md", "alpha\n");
  commitA = commitAll("release 1.0.0");

  writeUpstreamFile(".claude-plugin/plugin.json", manifest("demo", "1.1.0"));
  rmSync(join(upstream, "skills/alpha.md"));
  writeUpstreamFile("skills/beta.md", "beta\n");
  commitB = commitAll("release 1.1.0");

  writeUpstreamFile(".gitattributes", "*.md eol=crlf\n");
  writeUpstreamFile("notes.md", "line\n");
  commitC = commitAll("add a commit that carries an eol attribute");

  writeUpstreamFile(".claude-plugin/plugin.json", manifest("other", "1.2.0"));
  commitD = commitAll("manifest name that does not match the source");

  writeUpstreamFile(".claude-plugin/plugin.json", manifest("demo", "1.3.0"));
  writeUpstreamFile("tests/eval/results/run.gh.log", "log\n");
  commitE = commitAll("add a file the repository's .gitignore would drop");

  fakeRoot = join(scratch, "fake-repo");
  mkdirSync(join(fakeRoot, "scripts/lib"), { recursive: true });
  cpSync(updateScript, join(fakeRoot, "scripts/update-vendor.sh"));
  cpSync(libScript, join(fakeRoot, "scripts/lib/vendor.sh"));
  writeFileSync(join(fakeRoot, ".gitignore"), "*.log\n");
});

afterAll(() => {
  if (scratch.length > 0) rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  workspace = mkdtempSync(join(scratch, "workspace-"));
  seedWorkspace(workspace, commitA, "1.0.0");
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("scripts/update-vendor.sh", () => {
  it("raises the pin, replaces the vendor tree and provenance, and passes the build check", () => {
    const result = runUpdate(["demo", commitB]);

    expect(result.status, result.stderr).toBe(0);
    const lock = readLock();
    expect(lock.sources[0]).toMatchObject({
      commit: commitB,
      git_tree: git(upstream, ["rev-parse", `${commitB}^{tree}`]),
      version: "1.1.0",
      commit_object: "provenance/demo.commit",
    });
    const vendorRoot = join(workspace, "image/vendor");
    expect(readdirSync(join(vendorRoot, "demo/skills"))).toEqual(["beta.md"]);
    expect(readFileSync(join(vendorRoot, "provenance/demo.commit"), "utf8")).toBe(
      git(upstream, ["cat-file", "commit", commitB]) + "\n",
    );

    const verify = spawnSync(
      "bash",
      ["-c", 'source "$1"; vendor_check_lock "$2/image/vendor/LOCK.json" && vendor_verify_source "$2/image/vendor" demo "$3" "$4" provenance/demo.commit', "_", libScript, workspace, commitB, lock.sources[0].git_tree],
      { encoding: "utf8" },
    );
    expect(verify.status, verify.stderr).toBe(0);
  });

  it("exports the commit's bytes exactly, without applying the commit's eol attribute", () => {
    const result = runUpdate(["demo", commitC]);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(workspace, "image/vendor/demo/notes.md"), "utf8")).toBe("line\n");
    expect(vendorTree(join(workspace, "image/vendor/demo"))).toBe(git(upstream, ["rev-parse", `${commitC}^{tree}`]));
  });

  it.each([
    ["a short SHA", "abc1234"],
    ["an upper-case SHA", commitB.toUpperCase()],
    ["a ref name", "main"],
    ["a commit the repository does not contain", "0".repeat(40)],
  ])("refuses %s and leaves the vendor state unchanged", (_label, commit) => {
    const before = snapshot(join(workspace, "image/vendor"));

    const result = runUpdate(["demo", commit]);

    expect(result.status).toBe(1);
    expect(snapshot(join(workspace, "image/vendor"))).toEqual(before);
  });

  it("refuses an unknown source name", () => {
    const before = snapshot(join(workspace, "image/vendor"));

    const result = runUpdate(["missing", commitB]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no source named missing");
    expect(snapshot(join(workspace, "image/vendor"))).toEqual(before);
  });

  it("refuses a manifest whose name does not match the source, before anything is replaced", () => {
    const before = snapshot(join(workspace, "image/vendor"));

    const result = runUpdate(["demo", commitD]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("plugin.json name does not match source name demo");
    expect(snapshot(join(workspace, "image/vendor"))).toEqual(before);
  });

  it("refuses a tree that a repository's .gitignore would drop, before anything is replaced", () => {
    // A copy of the scripts whose repository ignores *.log and does not negate the vendor tree. The
    // real repository negates image/vendor, so the guard is exercised with a rule set that drops files.
    const before = snapshot(join(workspace, "image/vendor"));

    const result = runUpdate(["demo", commitE], join(fakeRoot, "scripts/update-vendor.sh"));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("would ignore");
    expect(result.stderr).toContain("tests/eval/results/run.gh.log");
    expect(snapshot(join(workspace, "image/vendor"))).toEqual(before);
  });

  it("accepts a log file under the vendor tree, because the repository negates image/vendor", () => {
    const result = runUpdate(["demo", commitE]);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(workspace, "image/vendor/demo/tests/eval/results/run.gh.log"), "utf8")).toBe("log\n");
  });

  it("restores the previous state byte for byte when the post-swap check fails", () => {
    // Fault injected only into a copy of the script: the post-swap verification is forced to fail, so the
    // trap has to put the previous vendor directory, commit object and LOCK.json back.
    const faultScript = makeFaultCopy("fault-restore", (text) =>
      text.replace('\nvendor_verify_source "$VENDOR_ROOT"', '\nfalse && vendor_verify_source "$VENDOR_ROOT"'),
    );
    const before = snapshot(join(workspace, "image/vendor"));

    const result = runUpdate(["demo", commitB], faultScript);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("final check failed");
    expect(result.stderr).toContain("the previous demo vendor state was restored");
    expect(snapshot(join(workspace, "image/vendor"))).toEqual(before);
    expect(readdirSync(join(workspace, "image")).filter((entry) => entry.startsWith(".update-vendor"))).toEqual([]);
  });

  it("leaves no staging directory behind after a successful update", () => {
    const result = runUpdate(["demo", commitB]);

    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(join(workspace, "image")).filter((entry) => entry.startsWith(".update-vendor"))).toEqual([]);
  });
});
