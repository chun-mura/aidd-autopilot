import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// scripts/check-vendor.sh is the vendor check that build-image.sh and CI run. The tree is hashed from the
// working directory, and untracked files are included (the hashing uses --force), so an extra file, an
// ignored file, a deleted file or a modified file must each change the tree and fail the check. Every
// failing case runs on a copy of image/vendor; the real tree is never changed.

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const checkScript = join(repositoryRoot, "scripts/check-vendor.sh");

let scratch = "";
let workspace = "";

function runCheck(root: string) {
  return spawnSync("bash", [checkScript], {
    encoding: "utf8",
    env: { ...process.env, AP_BUILD_CONTEXT: root },
  });
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "aidd-check-vendor-"));
});

afterAll(() => {
  if (scratch.length > 0) rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  workspace = mkdtempSync(join(scratch, "workspace-"));
  cpSync(join(repositoryRoot, "image/vendor"), join(workspace, "image/vendor"), { recursive: true });
});

describe("scripts/check-vendor.sh", () => {
  it("passes on the repository's vendor tree", () => {
    const result = spawnSync("bash", [checkScript], { encoding: "utf8" });

    expect(result.status, result.stderr).toBe(0);
  });

  it("passes without errors when the local git template creates info/ and a hook", () => {
    // A stock git template has info/ (and hooks); a custom template may lack it. The hash must not depend
    // on either, and no step may fail silently inside the `||` context the check runs in.
    const template = mkdtempSync(join(scratch, "template-"));
    mkdirSync(join(template, "info"));
    writeFileSync(join(template, "info/exclude"), "*.md\n");
    mkdirSync(join(template, "hooks"));
    writeFileSync(join(template, "hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const result = spawnSync("bash", [checkScript], {
      encoding: "utf8",
      env: { ...process.env, GIT_TEMPLATE_DIR: template },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("fails when a vendored file is deleted", () => {
    rmSync(join(workspace, "image/vendor/aidd/README.md"));

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vendor Git tree does not match LOCK.json: aidd");
  });

  it("fails when an extra file is added to a vendor directory", () => {
    writeFileSync(join(workspace, "image/vendor/superpowers/extra-file.md"), "extra\n");

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vendor Git tree does not match LOCK.json: superpowers");
  });

  it("fails when a file the repository ignores is added to a vendor directory", () => {
    // *.log is listed in the repository's .gitignore; a checkout would not contain this file.
    writeFileSync(join(workspace, "image/vendor/aidd/debug.log"), "log\n");

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vendor Git tree does not match LOCK.json: aidd");
  });

  it("fails when a vendored file is modified", () => {
    appendFileSync(join(workspace, "image/vendor/aidd/README.md"), "changed\n");

    const result = runCheck(workspace);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vendor Git tree does not match LOCK.json: aidd");
  });
});
