import { appendFile, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BranchBundleError, createBranchBundle } from "../src/branch-bundle.js";
import {
  commitFile,
  git,
  makeRepository,
  removeDirectories,
  temporaryDirectory,
} from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => removeDirectories(roots));

const BRANCH = "aidd/issue-7";

async function workspaceOnBranch(): Promise<{ workspace: string; base: string; outFile: string }> {
  const workspace = join(await temporaryDirectory(roots), "work");
  const { base } = await makeRepository(workspace);
  git(workspace, ["checkout", "-q", "-b", BRANCH]);
  await commitFile(workspace, "src/a.txt", "a\n", "first change");
  await commitFile(workspace, "src/b.txt", "b\n", "second change");
  return { workspace, base, outFile: join(await temporaryDirectory(roots), "branch.bundle") };
}

describe("createBranchBundle", () => {
  it("bundles the branch with its commits after base and returns the tip", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    const tip = git(workspace, ["rev-parse", "HEAD"]);

    const result = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile });

    expect(result).toEqual({ tip, commitCount: 2 });
    expect(git(workspace, ["bundle", "list-heads", outFile])).toContain(`${tip} refs/heads/${BRANCH}`);
  });

  it("produces a self-contained bundle that verifies in an empty repository", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile });
    const empty = join(await temporaryDirectory(roots), "empty.git");
    await mkdir(empty, { recursive: true });
    git(empty, ["init", "-q", "--bare", "."]);

    expect(git(empty, ["bundle", "verify", outFile])).toContain("The bundle records a complete history");
  });

  it("refuses a branch with zero commits after base", async () => {
    const workspace = join(await temporaryDirectory(roots), "work");
    const { base } = await makeRepository(workspace);
    git(workspace, ["checkout", "-q", "-b", BRANCH]);
    const outFile = join(await temporaryDirectory(roots), "branch.bundle");

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BranchBundleError);
    expect((error as BranchBundleError).code).toBe("zero-commits");
  });

  it("refuses a base that is not an ancestor of the branch", async () => {
    const workspace = join(await temporaryDirectory(roots), "work");
    const { base } = await makeRepository(workspace);
    git(workspace, ["checkout", "-q", "-b", "side"]);
    const unrelated = await commitFile(workspace, "side.txt", "side\n", "side commit");
    git(workspace, ["checkout", "-q", "-b", BRANCH, base]);
    await commitFile(workspace, "own.txt", "own\n", "own commit");
    const outFile = join(await temporaryDirectory(roots), "branch.bundle");

    const error = await createBranchBundle({ workspace, baseSha: unrelated, branch: BRANCH, outFile })
      .catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("not-descendant");
  });

  it("refuses when HEAD is not the tip of the named branch", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    git(workspace, ["checkout", "-q", "main"]);
    await commitFile(workspace, "main-only.txt", "m\n", "commit on main");

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile })
      .catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("head-not-branch");
  });

  it("refuses a branch outside the aidd namespace", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();

    const error = await createBranchBundle({ workspace, baseSha: base, branch: "main", outFile })
      .catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("invalid-input");
  });

  it("refuses a malformed base sha", async () => {
    const { workspace, outFile } = await workspaceOnBranch();

    const error = await createBranchBundle({ workspace, baseSha: "HEAD", branch: BRANCH, outFile })
      .catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("invalid-input");
  });

  it("refuses a workspace that borrows objects from another repository through alternates", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    await mkdir(join(workspace, ".git", "objects", "info"), { recursive: true });
    await writeFile(join(workspace, ".git", "objects", "info", "alternates"), "/somewhere/else/objects\n");

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile }).catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("unsafe-repository");
  });

  it("refuses a workspace whose .git is a symbolic link to another repository", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    const linked = join(await temporaryDirectory(roots), "linked");
    await mkdir(linked);
    await rename(join(workspace, ".git"), join(linked, ".git"));
    await symlink(join(linked, ".git"), join(workspace, ".git"));

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile }).catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("unsafe-repository");
  });

  it.each([
    ["a commondir redirect", (gitDir: string) => writeFile(join(gitDir, "commondir"), "../../elsewhere\n")],
    ["a shallow boundary", (gitDir: string) => writeFile(join(gitDir, "shallow"), "0000000000000000000000000000000000000000\n")],
    ["grafts that rewrite parents", async (gitDir: string) => {
      await mkdir(join(gitDir, "info"), { recursive: true });
      await writeFile(join(gitDir, "info", "grafts"), "0000000000000000000000000000000000000000\n");
    }],
  ])("refuses a repository with %s", async (_, plant) => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    await plant(join(workspace, ".git"));

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile }).catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("unsafe-repository");
  });

  it("refuses a repository whose object store is a symbolic link", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    const elsewhere = join(await temporaryDirectory(roots), "objects");
    await rename(join(workspace, ".git", "objects"), elsewhere);
    await symlink(elsewhere, join(workspace, ".git", "objects"));

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile }).catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("unsafe-repository");
  });

  it("refuses a repository config that includes other files", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    await appendFile(join(workspace, ".git", "config"), "[include]\n\tpath = /etc/hosts\n");

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile }).catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("unsafe-repository");
  });

  it("ignores replace refs, so a replaced tip still counts its real commits", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    const tip = git(workspace, ["rev-parse", "HEAD"]);
    const parent = git(workspace, ["rev-parse", "HEAD~1"]);
    // Replacing the tip with its parent would make the branch look like it has no commits after base.
    git(workspace, ["update-ref", `refs/replace/${tip}`, parent]);

    const result = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile });

    expect(result).toEqual({ tip, commitCount: 2 });
  });

  it("never overwrites an existing output file", async () => {
    const { workspace, base, outFile } = await workspaceOnBranch();
    await writeFile(outFile, "existing\n");

    const error = await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile })
      .catch((caught: unknown) => caught);

    expect((error as BranchBundleError).code).toBe("output-exists");
  });
});
