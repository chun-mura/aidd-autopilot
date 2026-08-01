import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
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
    try {
      await access(resolve(input.cwd, input.path), constants.R_OK);
    } catch {
      return false;
    }
    const pathStatus = await git(input.cwd, ["status", "--porcelain", "--", input.path]);
    return pathStatus.trim().length === 0
      && (await gitSucceeds(input.cwd, ["cat-file", "-e", `HEAD:${input.path}`]));
  }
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

async function gitSucceeds(cwd: string, arguments_: string[]): Promise<boolean> {
  try {
    await git(cwd, arguments_);
    return true;
  } catch {
    return false;
  }
}
