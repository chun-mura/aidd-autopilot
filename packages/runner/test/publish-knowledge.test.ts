import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BranchBundleError, createBranchBundle } from "../src/branch-bundle.js";
import { publishBranch, PublishError } from "../src/publish.js";
import { commitFile, git, makeRepository, removeDirectories, temporaryDirectory } from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => removeDirectories(roots));

const BRANCH = "aidd/issue-7";
const KNOWLEDGE = "aidd/issue-7-knowledge";
const credential = { token: "AIDD_FAKE_SECRET_knowledge", expiresAt: "2099-01-01T00:00:00Z" };

/** A work branch and a knowledge branch from the same base, each bundled (the knowledge one thin), and a bare remote. */
async function fixture() {
  const scratch = await temporaryDirectory(roots);
  const workspace = join(scratch, "work");
  const { base } = await makeRepository(workspace);
  git(workspace, ["checkout", "-q", "-b", KNOWLEDGE]);
  const knowledgeTip = await commitFile(workspace, "CLAUDE.md", "## a\n- b\n", "knowledge");
  git(workspace, ["checkout", "-q", "-b", BRANCH, base]);
  const tip = await commitFile(workspace, "src/feature.txt", "feature\n", "feature");
  const bundlePath = join(scratch, "branch.bundle");
  const knowledgeBundle = join(scratch, "knowledge.bundle");
  await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile: bundlePath });
  const thin = await createBranchBundle({ workspace, baseSha: base, branch: KNOWLEDGE, outFile: knowledgeBundle, mode: "knowledge" });
  const remote = join(scratch, "remote.git");
  await mkdir(remote);
  git(remote, ["init", "-q", "--bare", "."]);
  return { workspace, base, tip, knowledgeTip, thin, bundlePath, knowledgeBundle, remote };
}

describe("knowledge bundle and publish", () => {
  it("bundles the knowledge branch thin, without requiring it to be checked out", async () => {
    const fx = await fixture();
    expect(fx.thin).toEqual({ tip: fx.knowledgeTip, commitCount: 1 });
    expect(git(fx.workspace, ["bundle", "verify", fx.knowledgeBundle])).toBeDefined();
    expect(git(fx.workspace, ["bundle", "list-heads", fx.knowledgeBundle])).toBe(`${fx.knowledgeTip} refs/heads/${KNOWLEDGE}`);
  });

  it("refuses a knowledge branch with no commit beyond base", async () => {
    const fx = await fixture();
    git(fx.workspace, ["branch", "aidd/empty", fx.base]);
    await expect(createBranchBundle({ workspace: fx.workspace, baseSha: fx.base, branch: "aidd/empty", outFile: join(fx.workspace, "..", "e.bundle"), mode: "knowledge" }))
      .rejects.toBeInstanceOf(BranchBundleError);
  });

  it("pushes the work branch, then the knowledge branch, with one credential", async () => {
    const fx = await fixture();
    const result = await publishBranch({
      bundlePath: fx.bundlePath, branch: BRANCH, expectedTip: fx.tip, remote: fx.remote, credential,
      knowledge: { bundlePath: fx.knowledgeBundle, branch: KNOWLEDGE, expectedTip: fx.knowledgeTip },
      testing: { allowLocalRemote: true },
    });
    expect(result).toEqual({ branch: BRANCH, tip: fx.tip, knowledge: { status: "published", branch: KNOWLEDGE, tip: fx.knowledgeTip } });
    expect(git(fx.remote, ["rev-parse", `refs/heads/${BRANCH}`])).toBe(fx.tip);
    expect(git(fx.remote, ["rev-parse", `refs/heads/${KNOWLEDGE}`])).toBe(fx.knowledgeTip);
  });

  it("keeps the work branch published when the knowledge push fails", async () => {
    const fx = await fixture();
    const result = await publishBranch({
      bundlePath: fx.bundlePath, branch: BRANCH, expectedTip: fx.tip, remote: fx.remote, credential,
      knowledge: { bundlePath: fx.knowledgeBundle, branch: KNOWLEDGE, expectedTip: fx.tip },
      testing: { allowLocalRemote: true },
    });
    expect(result.knowledge).toEqual({ status: "refused", code: "tip-mismatch" });
    expect(git(fx.remote, ["rev-parse", `refs/heads/${BRANCH}`])).toBe(fx.tip);
    expect(git(fx.remote, ["for-each-ref", "--format=%(refname)"])).toBe(`refs/heads/${BRANCH}`);
  });

  it("skips the knowledge push when the time budget left after the work branch is too short, and keeps the work branch", async () => {
    const fx = await fixture();
    const result = await publishBranch({
      bundlePath: fx.bundlePath, branch: BRANCH, expectedTip: fx.tip, remote: fx.remote, credential,
      knowledge: { bundlePath: fx.knowledgeBundle, branch: KNOWLEDGE, expectedTip: fx.knowledgeTip },
      timeBudgetMs: 1,
      testing: { allowLocalRemote: true },
    });
    expect(result.knowledge).toEqual({ status: "refused", code: "timeout" });
    expect(git(fx.remote, ["for-each-ref", "--format=%(refname)"])).toBe(`refs/heads/${BRANCH}`);
  });

  it("refuses a knowledge branch outside aidd/ or equal to the work branch before any git command", async () => {
    const fx = await fixture();
    for (const branch of ["main", BRANCH]) {
      await expect(publishBranch({
        bundlePath: fx.bundlePath, branch: BRANCH, expectedTip: fx.tip, remote: fx.remote, credential,
        knowledge: { bundlePath: fx.knowledgeBundle, branch, expectedTip: fx.knowledgeTip },
        testing: { allowLocalRemote: true },
      })).rejects.toBeInstanceOf(PublishError);
    }
    expect(git(fx.remote, ["for-each-ref"])).toBe("");
  });
});
