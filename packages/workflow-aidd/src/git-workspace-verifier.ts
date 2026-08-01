import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import type { WorkspaceState, WorkspaceVerifier } from "./workspace-verifier.js";

export class GitWorkspaceVerifier implements WorkspaceVerifier {
  async inspect(input: { cwd: string; branch: string }): Promise<WorkspaceState> {
    const branch = (await git(input.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const clean = (await git(input.cwd, ["status", "--porcelain"])).trim().length === 0;
    const localHead = (await git(input.cwd, ["rev-parse", "HEAD"])).trim();
    const remoteBranchPushed = (await remoteBranchHead(input.cwd, input.branch)) === localHead;
    return { branch, clean, remoteBranchPushed };
  }

  async verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean> {
    if (!isSafeRelativePath(input.cwd, input.path)) return false;
    const state = await this.inspect(input);
    if (state.branch !== input.branch) return false;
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
}

function isContainedPath(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot.length > 0 && !pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot);
}

async function remoteBranchHead(cwd: string, branch: string): Promise<string | undefined> {
  try {
    const output = await git(cwd, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    return output.trim().split(/\s+/)[0];
  } catch {
    return undefined;
  }
}

function isSafeRelativePath(cwd: string, path: string): boolean {
  if (path.length === 0 || isAbsolute(path) || normalize(path) !== path) return false;
  const resolved = resolve(cwd, path);
  return relative(cwd, resolved) !== "" && !relative(cwd, resolved).startsWith("..");
}

async function git(cwd: string, arguments_: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile("git", arguments_, { cwd }, (error, stdout, stderr) => {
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
