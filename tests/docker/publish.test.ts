import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publishBranch, PublishError } from "../../packages/runner/src/publish.js";
import { DOCKER_ENABLED, fakeSecret } from "./support/harness.js";

// AC-PRIV-007 (local bare remote only). The publish stage pushes one verified branch to a local
// bare repository through the same publishBranch code the container runs. GitHub-side enforcement
// (rulesets, PAT scope) is not tested here: it is 未確認 until aidd #230. Fake tokens only.

const AUTHOR = ["-c", "user.email=w5@example.invalid", "-c", "user.name=W5"];
const BRANCH = "aidd/issue-7";
const EXPIRES_LATER = "2099-01-01T00:00:00Z";
const EXPIRED = "2001-01-01T00:00:00Z";

describe.skipIf(!DOCKER_ENABLED)("publish to a local bare remote (AC-PRIV-007)", () => {
  let root = "";
  let remote = "";
  let bundle = "";
  let tip = "";
  let other = "";
  const token = fakeSecret();

  function git(cwd: string, args: string[]): string {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...AUTHOR, ...args], { cwd, encoding: "utf8" }).trim();
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aidd-w5-publish-"));
    remote = join(root, "remote.git");
    const work = join(root, "work");
    git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    git(root, ["init", "-q", "-b", "main", work]);
    git(work, ["commit", "--allow-empty", "-q", "-m", "base"]);
    git(work, ["push", "-q", remote, "main"]);
    git(work, ["checkout", "-q", "-b", BRANCH]);
    git(work, ["commit", "--allow-empty", "-q", "-m", "work"]);
    tip = git(work, ["rev-parse", "HEAD"]);
    bundle = join(root, "branch.bundle");
    git(work, ["bundle", "create", bundle, `refs/heads/${BRANCH}`]);

    // A second bundle on another aidd branch and a non-fast-forward commit used by the force test.
    git(work, ["checkout", "-q", "main"]);
    git(work, ["checkout", "-q", "-b", "aidd/other"]);
    git(work, ["commit", "--allow-empty", "-q", "-m", "other"]);
    other = git(work, ["rev-parse", "HEAD"]);
    git(work, ["checkout", "-q", BRANCH]);
  });

  afterAll(async () => {
    if (root.length > 0) await rm(root, { recursive: true, force: true });
  });

  function options(overrides: Partial<Parameters<typeof publishBranch>[0]> = {}) {
    return {
      bundlePath: bundle,
      branch: BRANCH,
      expectedTip: tip,
      remote,
      credential: { token, expiresAt: EXPIRES_LATER },
      testing: { allowLocalRemote: true as const },
      ...overrides,
    };
  }

  function remoteRef(branch: string): string {
    try {
      return git(remote, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    } catch {
      return "";
    }
  }

  it("pushes exactly the bundle tip to the requested aidd branch", async () => {
    const result = await publishBranch(options());
    expect(result).toEqual({ branch: BRANCH, tip });
    expect(remoteRef(BRANCH)).toBe(tip);
  });

  it.each([
    ["main", "main"],
    ["a tag", "refs/tags/v1"],
    ["another namespace", "release/1"],
    ["a traversal path", "aidd/../main"],
  ])("refuses to publish %s and writes nothing to the remote", async (_, branch) => {
    const before = remoteRef("main");
    await expect(publishBranch(options({ branch }))).rejects.toMatchObject({ code: "branch-refused" });
    expect(remoteRef("main")).toBe(before);
    expect(remoteRef(branch)).toBe("");
  });

  it("refuses a non-fast-forward update instead of forcing it", async () => {
    // Put a different commit on the remote branch so that the bundle tip is not a descendant.
    git(remote, ["update-ref", `refs/heads/${BRANCH}`, other]);
    const before = remoteRef(BRANCH);
    await expect(publishBranch(options())).rejects.toMatchObject({ code: "push-failed" });
    expect(remoteRef(BRANCH)).toBe(before);
    git(remote, ["update-ref", `refs/heads/${BRANCH}`, tip]);
  });

  it("stops with an expired token before any push and never falls back to another credential", async () => {
    const before = remoteRef(BRANCH);
    const error = await publishBranch(options({
      branch: "aidd/expired-check",
      credential: { token, expiresAt: EXPIRED },
    })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PublishError);
    expect((error as PublishError).code).toBe("token-expired");
    expect((error as PublishError).message).not.toContain(token);
    expect(remoteRef("aidd/expired-check")).toBe("");
    expect(remoteRef(BRANCH)).toBe(before);
  });

  it("refuses a bundle whose tip differs from the expected tip", async () => {
    await expect(publishBranch(options({ expectedTip: other }))).rejects.toMatchObject({ code: "tip-mismatch" });
  });

  it("refuses a remote that is not a production remote unless the test option is set", async () => {
    await expect(publishBranch(options({ testing: undefined }))).rejects.toMatchObject({ code: "remote-refused" });
  });
});
