import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import type { WorkspaceVerifier } from "./workspace-verifier.js";

export class GitWorkspaceVerifier implements WorkspaceVerifier {
  async inspectLocal(input: { cwd: string; branch: string }): Promise<{ branch: string; clean: boolean; head: string }> {
    const branch = (await git(input.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const clean = (await git(input.cwd, ["status", "--porcelain"])).trim().length === 0;
    const head = (await git(input.cwd, ["rev-parse", "HEAD"])).trim();
    return { branch, clean, head };
  }

  async verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean> {
    if (!isSafeRelativePath(input.cwd, input.path)) return false;
    const branch = (await git(input.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (branch !== input.branch) return false;
    const documentPath = resolve(input.cwd, input.path);
    const linkStats = await lstat(documentPath).catch(() => undefined);
    if (linkStats === undefined || linkStats.isSymbolicLink()) return false;
    const canonicalRoot = await realpath((await git(input.cwd, ["rev-parse", "--show-toplevel"])).trim()).catch(() => undefined);
    const canonicalDocument = await realpath(documentPath).catch(() => undefined);
    if (canonicalRoot === undefined || canonicalDocument === undefined || !isContainedPath(canonicalRoot, canonicalDocument)) {
      return false;
    }
    const documentStats = await stat(canonicalDocument).catch(() => undefined);
    if (documentStats === undefined || !documentStats.isFile()) return false;
    const pathStatus = await git(input.cwd, ["--literal-pathspecs", "status", "--porcelain", "--", input.path]);
    const headMode = await gitFileMode(input.cwd, ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", input.path]);
    const indexMode = await gitFileMode(input.cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", input.path]);
    return pathStatus.trim().length === 0
      && isAllowedRegularFileMode(headMode)
      && isAllowedRegularFileMode(indexMode);
  }

  async commitsSince(input: { cwd: string; base: string }): Promise<string[]> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.base)) throw new Error("Base must be a full commit id");
    return (await git(input.cwd, ["rev-list", "--reverse", `${input.base}..HEAD`])).split("\n").filter((line) => line.length > 0);
  }
  async verifyDesignDocumentOnlyChange(input: { cwd: string; base: string; path: string }): Promise<boolean> {
    // Only a full object id: a ref name or revision expression could be moved or rewritten by the agent.
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.base)) return false;
    try {
      await git(input.cwd, ["rev-parse", "--verify", "--quiet", `${input.base}^{commit}`]);
    } catch {
      return false;
    }
    const changes = await git(input.cwd, ["diff", "--name-status", "--no-renames", "-z", `${input.base}...HEAD`]);
    return changes === `A\0${input.path}\0`;
  }

  async changedPaths(input: { cwd: string; base: string }): Promise<string[]> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.base)) throw new Error("base must be a full commit id");
    const changes = await git(input.cwd, ["diff", "--name-only", "--no-renames", "-z", `${input.base}...HEAD`]);
    return changes.split("\0").filter((path) => path.length > 0);
  }
}

function isContainedPath(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot.length > 0 && !pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot);
}

function isSafeRelativePath(cwd: string, path: string): boolean {
  if (path.length === 0 || isAbsolute(path) || normalize(path) !== path) return false;
  const resolved = resolve(cwd, path);
  return relative(cwd, resolved) !== "" && !relative(cwd, resolved).startsWith("..");
}

async function git(cwd: string, arguments_: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    // Replacement refs (git replace) would let the workspace show other commits than the branch bundle carries.
    execFile("git", ["--no-replace-objects", ...arguments_], { cwd }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr.trim() || error.message));
      else resolveOutput(stdout);
    });
  });
}

async function gitFileMode(cwd: string, arguments_: string[]): Promise<string | undefined> {
  try {
    const entries = (await git(cwd, arguments_)).split("\0").filter((entry) => entry.length > 0);
    const entry = entries[0];
    if (entries.length !== 1 || entry === undefined) return undefined;
    return /^(\d{6}) /.exec(entry)?.[1];
  } catch {
    return undefined;
  }
}

function isAllowedRegularFileMode(mode: string | undefined): boolean {
  return mode === "100644" || mode === "100755";
}
