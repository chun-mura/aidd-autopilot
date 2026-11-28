import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Interrupted pin updates. scripts/update-vendor.sh renames the previous files out and the new files in,
// one rename at a time, with LOCK.json last. A SIGKILL cannot run the trap, so the tree may be left in
// any intermediate state. The build's own check (vendor_check_lock, then vendor_verify_source for each
// source, run here exactly as build-image.sh runs them) must reject every mixed state, and the README
// recovery must return the tree to the original pin.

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
const CHECK_SCRIPT = `#!/bin/bash
# The build's vendor check, as scripts/build-image.sh runs it. Arguments: repository root, lib path.
set -euo pipefail
cd "$1"
source "$2"
vendor_check_lock image/vendor/LOCK.json
while IFS=$'\\t' read -r directory commit tree commit_object; do
  vendor_verify_source "$PWD/image/vendor" "$directory" "$commit" "$tree" "$commit_object"
done < <(jq -r '.sources[] | [.directory, .commit, .git_tree, .commit_object] | @tsv' image/vendor/LOCK.json)
`;

let scratch = "";
let upstream = "";
let emptyTree = "";
let commitA = "";
let commitB = "";
let bState = "";
let checkScript = "";

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...IDENTITY, ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
  return result.stdout.trim();
}

function writeUpstreamFile(path: string, contents: string): void {
  const absolute = join(upstream, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, contents);
}

function manifest(version: string): string {
  return JSON.stringify({ name: "demo", version, description: "fixture" }, null, 2) + "\n";
}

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

// Writes the vendor tree, provenance and LOCK.json for one commit into a repository root.
function seedVendor(root: string, sha: string, version: string): void {
  const vendorRoot = join(root, "image/vendor");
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

// A git repository whose HEAD holds the original pin A, so the README recovery has a committed source.
function makeWorkspace(): string {
  const root = mkdtempSync(join(scratch, "ws-"));
  git(root, ["init", "-q", "-b", "main"]);
  seedVendor(root, commitA, "1.0.0");
  git(root, ["add", "image/vendor"]);
  git(root, ["commit", "-q", "-m", "original pin"]);
  return root;
}

function pinOf(root: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(root, "image/vendor/LOCK.json"), "utf8")).sources[0].commit;
  } catch {
    return undefined;
  }
}

function runCheck(root: string): number | null {
  return spawnSync("bash", [checkScript, root, libScript], { encoding: "utf8", env: { ...process.env, TMPDIR: scratch } }).status;
}

// The README recovery, as written in README.md "プラグインの pin を上げる".
function runRecovery(root: string): void {
  git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "image/vendor"]);
  git(root, ["clean", "-fd", "--", "image/vendor"]);
  const stageDirs = spawnSync("bash", ["-c", 'rm -rf "$1"/image/.update-vendor.*', "_", root], { encoding: "utf8" });
  expect(stageDirs.status).toBe(0);
}

function mustBe(root: string, sha: string): void {
  expect(runCheck(root)).toBe(0);
  expect(pinOf(root)).toBe(sha);
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "aidd-update-vendor-interrupt-"));
  upstream = join(scratch, "upstream");
  mkdirSync(upstream);
  git(upstream, ["init", "-q", "-b", "main"]);
  emptyTree = git(upstream, ["hash-object", "-t", "tree", "-w", "/dev/null"]);

  writeUpstreamFile(".claude-plugin/plugin.json", manifest("1.0.0"));
  writeUpstreamFile("skills/alpha.md", "alpha\n");
  git(upstream, ["add", "--all"]);
  git(upstream, ["commit", "-q", "-m", "release 1.0.0"]);
  commitA = git(upstream, ["rev-parse", "HEAD"]);

  writeUpstreamFile(".claude-plugin/plugin.json", manifest("1.1.0"));
  writeUpstreamFile("skills/beta.md", "beta\n");
  git(upstream, ["add", "--all"]);
  git(upstream, ["commit", "-q", "-m", "release 1.1.0"]);
  commitB = git(upstream, ["rev-parse", "HEAD"]);

  // The new state B, built the same way the updater builds it, kept apart to copy pieces from.
  bState = join(scratch, "b-state");
  mkdirSync(bState);
  seedVendor(bState, commitB, "1.1.0");

  checkScript = join(scratch, "check.sh");
  writeFileSync(checkScript, CHECK_SCRIPT);
});

afterAll(() => {
  if (scratch.length > 0) rmSync(scratch, { recursive: true, force: true });
});

// Each state is built from the original pin A by moving in the pieces of B, in the updater's order.
function copyVendorDir(from: string, root: string): void {
  rmSync(join(root, "image/vendor/demo"), { recursive: true, force: true });
  cpSync(join(from, "image/vendor/demo"), join(root, "image/vendor/demo"), { recursive: true });
}
function copyCommitObject(from: string, root: string): void {
  cpSync(join(from, "image/vendor/provenance/demo.commit"), join(root, "image/vendor/provenance/demo.commit"));
}
function copyLock(from: string, root: string): void {
  cpSync(join(from, "image/vendor/LOCK.json"), join(root, "image/vendor/LOCK.json"));
}

describe("interrupted vendor pin update", () => {
  // Rejected states: the tree mixes pieces of A and B, or is missing a piece.
  const mixedStates: Array<[string, (root: string) => void]> = [
    ["after the previous vendor directory moved out", (root) => rmSync(join(root, "image/vendor/demo"), { recursive: true })],
    ["after the new vendor directory moved in", (root) => copyVendorDir(bState, root)],
    [
      "after the new commit object moved in",
      (root) => {
        copyVendorDir(bState, root);
        copyCommitObject(bState, root);
      },
    ],
    [
      "after LOCK.json moved out",
      (root) => {
        copyVendorDir(bState, root);
        copyCommitObject(bState, root);
        rmSync(join(root, "image/vendor/LOCK.json"));
      },
    ],
    [
      "after the new commit object moved in, with previous/ left behind",
      (root) => {
        copyVendorDir(bState, root);
        copyCommitObject(bState, root);
        mkdirSync(join(root, "image/.update-vendor.4242/previous"), { recursive: true });
      },
    ],
  ];

  it.each(mixedStates)("rejects a mixed state (%s), and the README recovery restores the original pin", (_label, build) => {
    const root = makeWorkspace();
    build(root);

    expect(runCheck(root)).not.toBe(0);

    runRecovery(root);
    mustBe(root, commitA);
    expect(git(root, ["status", "--porcelain"])).toBe("");
  });

  it("accepts a staging directory left behind, because the pin in force is still the original", () => {
    const root = makeWorkspace();
    const staged = join(root, "image/.update-vendor.4242/vendor");
    mkdirSync(join(staged, "provenance"), { recursive: true });
    cpSync(join(bState, "image/vendor/demo"), join(staged, "demo"), { recursive: true });
    cpSync(join(bState, "image/vendor/provenance/demo.commit"), join(staged, "provenance/demo.commit"));
    cpSync(join(bState, "image/vendor/LOCK.json"), join(staged, "LOCK.json"));

    // The build reads only image/vendor, so the leftover is outside the check and outside the image.
    mustBe(root, commitA);
    runRecovery(root);
    expect(existsSync(join(root, "image/.update-vendor.4242"))).toBe(false);
    mustBe(root, commitA);
  });

  it("accepts the complete new state left behind after the last rename, which is a consistent pin", () => {
    const root = makeWorkspace();
    copyVendorDir(bState, root);
    copyCommitObject(bState, root);
    copyLock(bState, root);

    mustBe(root, commitB);
  });
});

describe("real SIGKILL during an update", () => {
  it("never leaves an accepted mixed state across random kill points", async () => {
    const outcomes: string[] = [];
    for (let run = 0; run < 8; run += 1) {
      const root = makeWorkspace();
      const delayMs = Math.floor(Math.random() * 500);
      const child = spawn("bash", [updateScript, "demo", commitB], {
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          ...IDENTITY,
          AP_BUILD_CONTEXT: root,
          TMPDIR: scratch,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
          GIT_CONFIG_VALUE_0: REMOTE_URL,
        },
      });
      const exited = new Promise<string>((resolve) => child.on("exit", (code, signal) => resolve(`${code}/${signal}`)));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // The process already finished before the kill point; that run is a completed update.
      }
      const how = await exited;

      const accepted = runCheck(root) === 0;
      if (accepted) {
        expect([commitA, commitB]).toContain(pinOf(root));
        outcomes.push(`delay=${delayMs}ms ${how} accepted pin=${pinOf(root) === commitA ? "A" : "B"}`);
      } else {
        runRecovery(root);
        mustBe(root, commitA);
        outcomes.push(`delay=${delayMs}ms ${how} rejected -> recovered to A`);
      }
      rmSync(root, { recursive: true, force: true });
    }
    console.info(`SIGKILL outcomes:\n${outcomes.join("\n")}`);
    expect(outcomes).toHaveLength(8);
  }, 120_000);
});
