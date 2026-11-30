import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitWorkspaceVerifier } from "../src/index.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("GitWorkspaceVerifier.commitsSince", () => {
  it("lists the full ids of the commits after base, oldest first, and refuses a base that is not a full id", async () => {
    const repository = await repositoryWithDesignDirectory();
    const base = (await git(repository, ["rev-parse", "HEAD"])).trim();
    await git(repository, ["commit", "--allow-empty", "-m", "one"]);
    const first = (await git(repository, ["rev-parse", "HEAD"])).trim();
    await git(repository, ["commit", "--allow-empty", "-m", "two"]);
    const second = (await git(repository, ["rev-parse", "HEAD"])).trim();

    await expect(new GitWorkspaceVerifier().commitsSince({ cwd: repository, base })).resolves.toEqual([first, second]);
    await expect(new GitWorkspaceVerifier().commitsSince({ cwd: repository, base: second })).resolves.toEqual([]);
    await expect(new GitWorkspaceVerifier().commitsSince({ cwd: repository, base: "HEAD~1" })).rejects.toThrow();
  });
});

describe("GitWorkspaceVerifier", () => {
  it("reports the branch, cleanliness, and the commit the branch points at", async () => {
    const repository = await repositoryWithDesignDirectory();
    const branch = (await git(repository, ["branch", "--show-current"])).trim();
    const head = (await git(repository, ["rev-parse", "HEAD"])).trim();

    await expect(new GitWorkspaceVerifier().inspectLocal({ cwd: repository, branch }))
      .resolves.toEqual({ branch, clean: true, head });
  });

  it("accepts a committed regular design document inside the repository", async () => {
    const repository = await repositoryWithDesignDirectory();
    const branch = await git(repository, ["branch", "--show-current"]);

    await expect(new GitWorkspaceVerifier().verifyDesignDocument({
      cwd: repository,
      branch: branch.trim(),
      path: "docs/design/committed.md",
    })).resolves.toBe(true);
  });

  it("rejects a committed design-document directory", async () => {
    const repository = await repositoryWithDesignDirectory();
    const branch = await git(repository, ["branch", "--show-current"]);

    await expect(new GitWorkspaceVerifier().verifyDesignDocument({
      cwd: repository,
      branch: branch.trim(),
      path: "docs/design",
    })).resolves.toBe(false);
  });

  it("rejects a committed design-document symlink outside the repository", async () => {
    const repository = await repositoryWithDesignDirectory();
    const externalDirectory = await temporaryDirectory();
    const externalDocument = join(externalDirectory, "outside.md");
    await writeFile(externalDocument, "outside\n");
    await symlink(externalDocument, join(repository, "docs/design/external.md"));
    await git(repository, ["add", "docs/design/external.md"]);
    await git(repository, ["commit", "-m", "add external link"]);
    const branch = await git(repository, ["branch", "--show-current"]);

    await expect(new GitWorkspaceVerifier().verifyDesignDocument({
      cwd: repository,
      branch: branch.trim(),
      path: "docs/design/external.md",
    })).resolves.toBe(false);
  });

  it("rejects a committed in-repository symlink to an uncommitted target", async () => {
    const repository = await repositoryWithDesignDirectory();
    const target = join(repository, "docs/design/uncommitted.md");
    await writeFile(target, "uncommitted\n");
    await symlink("uncommitted.md", join(repository, "docs/design/link.md"));
    await git(repository, ["add", "docs/design/link.md"]);
    await git(repository, ["commit", "-m", "add link"]);
    const branch = await git(repository, ["branch", "--show-current"]);

    await expect(new GitWorkspaceVerifier().verifyDesignDocument({
      cwd: repository,
      branch: branch.trim(),
      path: "docs/design/link.md",
    })).resolves.toBe(false);
  });

  it("rejects a Git symlink checked out as a regular file with core.symlinks=false", async () => {
    const repository = await repositoryWithDesignDirectory();
    const documentPath = join(repository, "docs/design/link.md");
    await symlink("committed.md", documentPath);
    await git(repository, ["add", "docs/design/link.md"]);
    await git(repository, ["commit", "-m", "add link"]);
    await git(repository, ["config", "core.symlinks", "false"]);
    await unlink(documentPath);
    await git(repository, ["checkout", "--", "docs/design/link.md"]);
    const branch = await git(repository, ["branch", "--show-current"]);

    expect((await lstat(documentPath)).isSymbolicLink()).toBe(false);
    expect((await git(repository, ["status", "--porcelain"])).trim()).toBe("");
    await expect(new GitWorkspaceVerifier().verifyDesignDocument({
      cwd: repository,
      branch: branch.trim(),
      path: "docs/design/link.md",
    })).resolves.toBe(false);
  });
});

describe("GitWorkspaceVerifier.verifyDesignDocumentOnlyChange", () => {
  async function repositoryWithBase(): Promise<{ repository: string; base: string }> {
    const repository = await repositoryWithDesignDirectory();
    return { repository, base: (await git(repository, ["rev-parse", "HEAD"])).trim() };
  }

  async function commitFile(repository: string, path: string, content: string): Promise<void> {
    await mkdir(join(repository, path, ".."), { recursive: true });
    await writeFile(join(repository, path), content);
    await git(repository, ["add", path]);
    await git(repository, ["commit", "-m", `change ${path}`]);
  }

  it("accepts a branch that only adds the design document", async () => {
    const { repository, base } = await repositoryWithBase();
    await commitFile(repository, "docs/design/new.md", "new\n");

    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base, path: "docs/design/new.md" }))
      .resolves.toBe(true);
  });

  it("rejects a branch with no change from the base", async () => {
    const { repository, base } = await repositoryWithBase();

    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base, path: "docs/design/committed.md" }))
      .resolves.toBe(false);
  });

  it("rejects a branch that only modifies an existing design document", async () => {
    const { repository, base } = await repositoryWithBase();
    await commitFile(repository, "docs/design/committed.md", "changed\n");

    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base, path: "docs/design/committed.md" }))
      .resolves.toBe(false);
  });

  it("rejects a branch that commits another file with the design document", async () => {
    const { repository, base } = await repositoryWithBase();
    await commitFile(repository, "docs/design/new.md", "new\n");
    await commitFile(repository, ".github/workflows/ci.yml", "on: push\n");

    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base, path: "docs/design/new.md" }))
      .resolves.toBe(false);
  });

  it("ignores a replacement ref that disguises code commits as the design document", async () => {
    const { repository, base } = await repositoryWithBase();
    const branch = (await git(repository, ["branch", "--show-current"])).trim();
    await commitFile(repository, "src/feature.ts", "code\n");
    await commitFile(repository, "docs/design/new.md", "new\n");
    const tip = (await git(repository, ["rev-parse", "HEAD"])).trim();
    await git(repository, ["checkout", "-q", "-b", "fake", base]);
    await commitFile(repository, "docs/design/new.md", "new\n");
    const fake = (await git(repository, ["rev-parse", "HEAD"])).trim();
    await git(repository, ["checkout", "-q", branch]);
    await git(repository, ["replace", tip, fake]);
    expect(await git(repository, ["diff", "--name-status", `${base}...HEAD`])).toBe("A\tdocs/design/new.md\n");

    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base, path: "docs/design/new.md" }))
      .resolves.toBe(false);
  });

  it("rejects a base that does not resolve to a commit", async () => {
    const { repository } = await repositoryWithBase();
    await commitFile(repository, "docs/design/new.md", "new\n");

    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base: "b".repeat(40), path: "docs/design/new.md" }))
      .resolves.toBe(false);
    await expect(new GitWorkspaceVerifier().verifyDesignDocumentOnlyChange({ cwd: repository, base: "HEAD~1", path: "docs/design/new.md" }))
      .resolves.toBe(false);
  });
});

describe("GitWorkspaceVerifier.changedPaths", () => {
  async function commitFile(repository: string, path: string, content: string): Promise<void> {
    await mkdir(join(repository, path, ".."), { recursive: true });
    await writeFile(join(repository, path), content);
    await git(repository, ["add", path]);
    await git(repository, ["commit", "-m", `change ${path}`]);
  }

  it("lists every path the branch changes against the base, a rename as both paths", async () => {
    const repository = await repositoryWithDesignDirectory();
    const base = (await git(repository, ["rev-parse", "HEAD"])).trim();
    await commitFile(repository, ".aidd/autopilot.json", "{}\n");
    await commitFile(repository, "src/a b.ts", "code\n");
    await git(repository, ["mv", "docs/design/committed.md", "docs/moved.md"]);
    await git(repository, ["commit", "-m", "rename"]);

    const paths = await new GitWorkspaceVerifier().changedPaths({ cwd: repository, base });

    expect(paths.sort()).toEqual([".aidd/autopilot.json", "docs/design/committed.md", "docs/moved.md", "src/a b.ts"]);
  });

  it("throws for a base that is not a full commit id or does not resolve", async () => {
    const repository = await repositoryWithDesignDirectory();

    await expect(new GitWorkspaceVerifier().changedPaths({ cwd: repository, base: "HEAD~1" })).rejects.toThrow();
    await expect(new GitWorkspaceVerifier().changedPaths({ cwd: repository, base: "b".repeat(40) })).rejects.toThrow();
  });
});

async function repositoryWithDesignDirectory(): Promise<string> {
  const repository = await temporaryDirectory();
  await git(repository, ["init"]);
  await git(repository, ["config", "user.name", "Workflow Test"]);
  await git(repository, ["config", "user.email", "workflow@example.test"]);
  await mkdir(join(repository, "docs/design"), { recursive: true });
  await writeFile(join(repository, "docs/design/committed.md"), "design\n");
  await git(repository, ["add", "docs/design/committed.md"]);
  await git(repository, ["commit", "-m", "add design"]);
  return repository;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "workflow-aidd-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(cwd: string, arguments_: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", arguments_, { cwd }, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(stderr || error.message));
    });
  });
}
