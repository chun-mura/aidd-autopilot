import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { isAllowedBranch, isObjectId, runGit } from "./git.js";

export type BranchBundleErrorCode =
  | "invalid-input"
  | "output-exists"
  | "head-not-branch"
  | "zero-commits"
  | "not-descendant";

export class BranchBundleError extends Error {
  constructor(readonly code: BranchBundleErrorCode, message: string) {
    super(message);
    this.name = "BranchBundleError";
  }
}

export interface BranchBundleOptions {
  /** Workspace repository written by the workflow. It is read, never trusted for config or hooks. */
  workspace: string;
  /** The base commit the workflow started from (recorded in the RunRecord). */
  baseSha: string;
  /** The aidd/ branch that must be checked out at HEAD. */
  branch: string;
  /** New file. An existing path is never overwritten. */
  outFile: string;
  timeoutMs?: number;
}

export interface BranchBundleResult {
  tip: string;
  commitCount: number;
}

/**
 * Writes a git bundle of `refs/heads/<branch>` for the workspace.
 *
 * The bundle carries the full history, not `base..HEAD` as a thin bundle. The
 * ingest stage has no network and a fresh repository without the base commit,
 * so a thin bundle could not be verified there. Ingest still requires the tip to
 * descend from `baseSha` and to have at least one commit beyond it.
 */
export async function createBranchBundle(options: BranchBundleOptions): Promise<BranchBundleResult> {
  if (!isObjectId(options.baseSha) || !isAllowedBranch(options.branch)) {
    throw new BranchBundleError("invalid-input", "Base sha or branch is not allowed");
  }
  if (await exists(options.outFile)) {
    throw new BranchBundleError("output-exists", "Bundle output file already exists");
  }
  const timeoutMs = options.timeoutMs ?? 60_000;
  const cwd = options.workspace;
  const ref = `refs/heads/${options.branch}`;
  // The runner (root) reads a workspace the workflow user owns. Git refuses such a repository
  // unless it is listed as safe, so that one path is declared safe for this process only.
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: cwd };
  const head = (await runGit(["rev-parse", "--verify", "HEAD^{commit}"], { cwd, timeoutMs, env })).stdout.trim();
  const branchTip = (await runGit(["rev-parse", "--verify", `${ref}^{commit}`], { cwd, timeoutMs, env })).stdout.trim();
  if (head !== branchTip) {
    throw new BranchBundleError("head-not-branch", "HEAD is not the tip of the requested branch");
  }
  if (head === options.baseSha) {
    throw new BranchBundleError("zero-commits", "Branch has no commits after base");
  }
  const ancestor = await runGit(["merge-base", "--is-ancestor", options.baseSha, head], {
    cwd,
    timeoutMs,
    env,
    allowedExitCodes: [0, 1],
  });
  if (ancestor.exitCode !== 0) {
    throw new BranchBundleError("not-descendant", "Base is not an ancestor of the branch");
  }
  const count = (
    await runGit(["rev-list", "--count", `${options.baseSha}..${head}`], { cwd, timeoutMs, env })
  ).stdout.trim();
  const commitCount = Number(count);
  if (!Number.isInteger(commitCount) || commitCount < 1) {
    throw new BranchBundleError("zero-commits", "Branch has no commits after base");
  }
  await runGit(["bundle", "create", resolve(options.outFile), ref], { cwd, timeoutMs, env });
  return { tip: head, commitCount };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
