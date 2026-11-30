import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GitCommandError, isAllowedBranch, isObjectId, runGit } from "./git.js";

/**
 * Publish stage: pushes one verified branch tip to one branch of one repository.
 * It holds a single credential, never falls back to another one, and never forces.
 */

export type PublishErrorCode =
  | "invalid-input"
  | "branch-refused"
  | "remote-refused"
  | "token-invalid"
  | "token-expiry-unparsable"
  | "token-expired"
  | "bundle-invalid"
  | "tip-mismatch"
  | "branch-moved"
  | "push-failed"
  | "timeout";

export class PublishError extends Error {
  /** The HTTP status the remote answered with, when the push reached it. Never the response body. */
  constructor(readonly code: PublishErrorCode, message: string, readonly httpStatus?: number) {
    super(message);
    this.name = "PublishError";
  }
}

export interface PublishCredential {
  token: string;
  /** RFC 3339 timestamp with an explicit offset, e.g. 2026-12-31T00:00:00Z. */
  expiresAt: string;
}

export interface PublishOptions {
  bundlePath: string;
  branch: string;
  expectedTip: string;
  /**
   * Set for a follow-up, which adds commits to an existing branch: the remote branch must still be at this commit
   * (the pull request head the run started from), or nothing is pushed. Absent for a new branch.
   */
  expectedRemoteTip?: string;
  remote: string;
  credential: PublishCredential;
  /**
   * The knowledge branch (Issue #30), pushed after the work branch with the same credential. Its bundle is thin, so it
   * is fetched into the repository that already holds the work branch. Its failure never changes the work branch's.
   */
  knowledge?: { bundlePath: string; branch: string; expectedTip: string };
  now?: Date;
  scratchDirectory?: string;
  timeoutMs?: number;
  /**
   * Time the whole publish may take, from the start of publishBranch. The knowledge push gets only what the work
   * branch's push left, and is skipped (refused with "timeout") when too little is left, so it can never make the
   * stage overrun its timeout after the work branch was pushed.
   */
  timeBudgetMs?: number;
  /**
   * Test-only. `allowLocalRemote` accepts an absolute local repository path, and `allowRemote`
   * accepts one exact URL. The CLI never sets either, so production remotes are limited to
   * https://github.com/<owner>/<repo>.git.
   */
  testing?: { allowLocalRemote?: true; allowRemote?: string };
}

export interface PublishResult {
  branch: string;
  tip: string;
  knowledge?: { status: "published"; branch: string; tip: string } | { status: "refused"; code: PublishErrorCode };
}

/** The only parent variables the push may see. The proxy is how the stage reaches GitHub. */
const PROXY_ENVIRONMENT_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;
const PRODUCTION_REMOTE = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\.git$/;
const EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TOKEN = /^[\x21-\x7e]{1,4096}$/;

/** Below this much time left, a knowledge step is not started. */
const MIN_KNOWLEDGE_STEP_MS = 5_000;

export function isProductionRemote(remote: string): boolean {
  return PRODUCTION_REMOTE.test(remote);
}

export async function publishBranch(options: PublishOptions): Promise<PublishResult> {
  if (!isAllowedBranch(options.branch)) throw new PublishError("branch-refused", "Branch is not an allowed aidd/ branch");
  if (!isObjectId(options.expectedTip)) throw new PublishError("invalid-input", "Expected tip must be a full commit id");
  if (options.knowledge !== undefined && (!isAllowedBranch(options.knowledge.branch) || options.knowledge.branch === options.branch)) {
    throw new PublishError("branch-refused", "Knowledge branch is not an allowed aidd/ branch");
  }
  if (options.knowledge !== undefined && !isObjectId(options.knowledge.expectedTip)) {
    throw new PublishError("invalid-input", "Knowledge expected tip must be a full commit id");
  }
  if (options.expectedRemoteTip !== undefined && !isObjectId(options.expectedRemoteTip)) {
    throw new PublishError("invalid-input", "Expected remote tip must be a full commit id");
  }
  checkRemote(options.remote, options.testing);
  checkCredential(options.credential, options.now ?? new Date());

  const timeoutMs = options.timeoutMs ?? 120_000;
  const deadline = Date.now() + (options.timeBudgetMs ?? Number.POSITIVE_INFINITY);
  const ref = `refs/heads/${options.branch}`;
  const scratch = await mkdtemp(join(options.scratchDirectory ?? tmpdir(), "aidd-publish-"));
  try {
    const repository = join(scratch, "repository.git");
    await mkdir(repository, { mode: 0o700 });
    await git(["init", "--quiet", "--bare", "."], repository, timeoutMs, "bundle-invalid");
    await git(
      ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", resolve(options.bundlePath), `${ref}:${ref}`],
      repository,
      timeoutMs,
      "bundle-invalid",
    );
    const tip = (await git(["rev-parse", "--verify", `${ref}^{commit}`], repository, timeoutMs, "bundle-invalid")).stdout.trim();
    if (tip !== options.expectedTip) throw new PublishError("tip-mismatch", "Bundle tip does not match the expected tip");

    // Only the remote calls (ls-remote for a follow-up, then the push) see the token, as a header for the
    // remote's origin. No askpass file is written, so nothing needs an executable mount. Credential helpers
    // are cleared so that no other source of credentials can answer in its place.
    const remoteEnvironment = { ...proxyEnvironment(process.env), ...credentialEnvironment(options.remote, options.credential.token) };
    if (options.expectedRemoteTip !== undefined) {
      // The push is never forced, so the remote would refuse a non-fast-forward anyway. Checking first tells a
      // person's concurrent push apart from any other refusal. --force-with-lease is not used: it would let a
      // non-fast-forward through whenever the lease matched.
      const listed = (await git(["ls-remote", options.remote, ref], repository, timeoutMs, "push-failed", remoteEnvironment)).stdout;
      const current = listed.split("\n").find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0];
      if (current !== options.expectedRemoteTip) throw new PublishError("branch-moved", "Remote branch is no longer at the expected tip");
    }
    await git(["push", "--no-follow-tags", options.remote, `${tip}:${ref}`], repository, timeoutMs, "push-failed", remoteEnvironment);
    if (options.knowledge === undefined) return { branch: options.branch, tip };
    return { branch: options.branch, tip, knowledge: await pushKnowledge(options, options.knowledge, repository, timeoutMs, deadline) };
  } catch (error: unknown) {
    throw redact(error, options.credential.token);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function pushKnowledge(
  options: PublishOptions,
  knowledge: NonNullable<PublishOptions["knowledge"]>,
  repository: string,
  timeoutMs: number,
  deadline: number,
): Promise<NonNullable<PublishResult["knowledge"]>> {
  const ref = `refs/heads/${knowledge.branch}`;
  // Each step gets the smaller of its usual timeout and what is left before the deadline.
  const stepTimeout = (): number => {
    const left = deadline - Date.now();
    if (left < MIN_KNOWLEDGE_STEP_MS) throw new PublishError("timeout", "Too little publish time is left for the knowledge branch");
    return Math.min(timeoutMs, left);
  };
  try {
    await git(
      // No background auto maintenance after this second fetch: the scratch repository is removed right after the push.
      ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", resolve(knowledge.bundlePath), `${ref}:${ref}`],
      repository,
      stepTimeout(),
      "bundle-invalid",
    );
    const tip = (await git(["rev-parse", "--verify", `${ref}^{commit}`], repository, stepTimeout(), "bundle-invalid")).stdout.trim();
    if (tip !== knowledge.expectedTip) throw new PublishError("tip-mismatch", "Knowledge bundle tip does not match the expected tip");
    await git(["push", "--no-follow-tags", options.remote, `${tip}:${ref}`], repository, stepTimeout(), "push-failed", {
      ...proxyEnvironment(process.env),
      ...credentialEnvironment(options.remote, options.credential.token),
    });
    return { status: "published", branch: knowledge.branch, tip };
  } catch (error: unknown) {
    if (error instanceof PublishError) return { status: "refused", code: error.code };
    throw error;
  }
}

function checkRemote(remote: string, testing: PublishOptions["testing"]): void {
  if (testing?.allowRemote !== undefined && testing.allowRemote === remote) return;
  if (testing?.allowLocalRemote === true && isAbsolute(remote) && !remote.includes("@")) return;
  if (!isProductionRemote(remote)) {
    throw new PublishError("remote-refused", "Remote must be https://github.com/<owner>/<repo>.git");
  }
}

function checkCredential(credential: PublishCredential, now: Date): void {
  if (!TOKEN.test(credential.token)) throw new PublishError("token-invalid", "Credential token is malformed");
  if (!EXPIRY.test(credential.expiresAt) || !Number.isFinite(Date.parse(credential.expiresAt))) {
    throw new PublishError("token-expiry-unparsable", "Credential expiry is not a valid timestamp");
  }
  if (Date.parse(credential.expiresAt) <= now.getTime()) {
    throw new PublishError("token-expired", "Credential has expired");
  }
}

async function git(
  arguments_: string[],
  cwd: string,
  timeoutMs: number,
  failureCode: PublishErrorCode,
  env: Record<string, string> = {},
) {
  try {
    return await runGit(arguments_, { cwd, timeoutMs, env });
  } catch (error: unknown) {
    if (error instanceof GitCommandError && error.kind === "timeout") {
      throw new PublishError("timeout", "Git operation timed out");
    }
    if (error instanceof GitCommandError) {
      throw new PublishError(failureCode, failureMessage(failureCode), error.httpStatus);
    }
    throw error;
  }
}

function failureMessage(code: PublishErrorCode): string {
  return code === "push-failed" ? "Push was rejected or failed" : "Bundle could not be read or fetched";
}

/** Removes the token from anything that might be printed, including an unexpected error text. */
function redact(error: unknown, token: string): unknown {
  if (error instanceof PublishError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(token)) return new PublishError("push-failed", "Publish failed");
  return error;
}

function proxyEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of PROXY_ENVIRONMENT_NAMES) {
    const value = source[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/**
 * Git configuration for one push only. For an HTTPS remote the token is sent as a Basic header keyed
 * to that remote's origin. The key does not stop a redirect: git re-sends extra headers after an
 * initial redirect to another host. What limits the token is the fixed remote
 * (https://github.com/<owner>/<repo>.git, set by the controller) and the publish stage's egress
 * allowlist, which is the only route the push can take off that host.
 */
function credentialEnvironment(remote: string, token: string): Record<string, string> {
  const entries: Array<[string, string]> = [["credential.helper", ""]];
  if (remote.startsWith("https://")) {
    const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
    entries.push([`http.${new URL(remote).origin}/.extraHeader`, `Authorization: Basic ${encoded}`]);
  }
  const environment: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
}
