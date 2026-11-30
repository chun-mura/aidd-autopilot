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
