import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isAllowedBranch, isObjectId, runGit } from "./git.js";

export type BranchBundleErrorCode =
  | "invalid-input"
  | "unsafe-repository"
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
  /** The aidd/ branch that must be checked out at HEAD (for a knowledge bundle: any aidd/ branch, HEAD is not checked). */
  branch: string;
  /**
   * "knowledge" writes a thin bundle of `base..branch` for the knowledge branch (Issue #30). Ingest and publish fetch
   * it after branch.bundle, which carries the base commit, so the knowledge bundle need not repeat the history.
   */
  mode?: "work" | "knowledge";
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
  const workspace = resolve(options.workspace);
  const gitDir = await plainRepositoryDirectory(workspace);
  const cwd = workspace;
  const ref = `refs/heads/${options.branch}`;
  // The runner (root) reads a workspace the workflow user owns. Git refuses such a repository
  // unless it is listed as safe, so those two paths are declared safe for this process only. Replace
  // refs are ignored, so the commits that were written are the commits that are counted and bundled.
  const env = {
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: workspace,
    GIT_CONFIG_KEY_1: "safe.directory",
    GIT_CONFIG_VALUE_1: gitDir,
  };
  const git = (arguments_: string[], extra: { allowedExitCodes?: readonly number[] } = {}) =>
    runGit([`--git-dir=${gitDir}`, ...arguments_], { cwd, timeoutMs, env, ...extra });
  const knowledge = options.mode === "knowledge";
  const branchTip = (await git(["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
  const head = knowledge ? branchTip : (await git(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
  if (head !== branchTip) {
    throw new BranchBundleError("head-not-branch", "HEAD is not the tip of the requested branch");
  }
  if (head === options.baseSha) {
    throw new BranchBundleError("zero-commits", "Branch has no commits after base");
  }
  const ancestor = await git(["merge-base", "--is-ancestor", options.baseSha, head], { allowedExitCodes: [0, 1] });
  if (ancestor.exitCode !== 0) {
    throw new BranchBundleError("not-descendant", "Base is not an ancestor of the branch");
  }
  const count = (await git(["rev-list", "--count", `${options.baseSha}..${head}`])).stdout.trim();
  const commitCount = Number(count);
  if (!Number.isInteger(commitCount) || commitCount < 1) {
    throw new BranchBundleError("zero-commits", "Branch has no commits after base");
  }
  await git(["bundle", "create", resolve(options.outFile), ref, ...(knowledge ? [`^${options.baseSha}`] : [])]);
  return { tip: head, commitCount };
}

/**
 * The repository the workflow wrote must be a plain directory: no symbolic link on the path, no
 * alternate object store borrowed from elsewhere, and no config include that could pull in more
 * configuration. Anything else is refused before git reads it.
 */
async function plainRepositoryDirectory(workspace: string): Promise<string> {
  const gitDir = join(workspace, ".git");
  const workspaceStat = await lstat(workspace);
  const gitDirStat = await lstat(gitDir);
  if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) {
    throw new BranchBundleError("unsafe-repository", "Workspace is not a plain directory");
  }
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) {
    throw new BranchBundleError("unsafe-repository", "Repository directory is not a plain directory");
  }
  if (await exists(join(gitDir, "objects", "info", "alternates"))) {
    throw new BranchBundleError("unsafe-repository", "Repository borrows objects through alternates");
  }
  const objectsStat = await lstat(join(gitDir, "objects"));
  if (!objectsStat.isDirectory() || objectsStat.isSymbolicLink()) {
    throw new BranchBundleError("unsafe-repository", "Repository object store is not a plain directory");
  }
  // Each of these changes which objects or parents git reads, from outside the repository's own store
  // or its history. None is needed for a branch the workflow commits, so the repository is refused.
  for (const marker of ["commondir", "shallow", join("info", "grafts")]) {
    if (await exists(join(gitDir, marker))) {
      throw new BranchBundleError("unsafe-repository", `Repository has ${marker}, which changes what git reads`);
    }
  }
  const config = await readFile(join(gitDir, "config"), "utf8");
  if (/\[include/iu.test(config)) {
    throw new BranchBundleError("unsafe-repository", "Repository config includes other files");
  }
  return gitDir;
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
