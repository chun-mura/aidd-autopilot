import { execFile } from "node:child_process";

/**
 * Hardened git invocation shared by the branch bundler, ingest, and publisher.
 * Every call runs with a fixed environment (no ambient GIT_* variables, no
 * system or global config) and with hooks and fsmonitor disabled, because the
 * repositories it touches were written by an untrusted workflow.
 */

export type GitFailureKind = "timeout" | "failed";

export class GitCommandError extends Error {
  /** The HTTP status a remote returned, when git reported one. Only the status is kept from stderr. */
  constructor(readonly kind: GitFailureKind, readonly subcommand: string, readonly httpStatus?: number) {
    super(kind === "timeout" ? `git ${subcommand} timed out` : `git ${subcommand} failed`);
    this.name = "GitCommandError";
  }
}

export interface GitOptions {
  cwd: string;
  timeoutMs: number;
  /** PATH for the git process. Defaults to the parent's PATH. Tests use it to put a shim first. */
  path?: string;
  /** Extra environment for this call only, such as a credential helper variable. */
  env?: Record<string, string>;
  /** Exit codes that resolve instead of throwing, e.g. `merge-base --is-ancestor` returns 1. */
  allowedExitCodes?: readonly number[];
  /** Written to the process's stdin, e.g. object ids for `cat-file --batch-check`. */
  input?: string;
}

export interface GitResult {
  stdout: string;
  exitCode: number;
}

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const HARDENED_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const;

export function runGit(arguments_: readonly string[], options: GitOptions): Promise<GitResult> {
  const environment: Record<string, string> = {
    PATH: options.path ?? process.env.PATH ?? "/usr/bin:/bin",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    ...options.env,
    // Replacement refs (git replace) let a repository show other objects than it stores. Never honour them:
    // what is inspected must be what is bundled and pushed.
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const subcommand = arguments_[0] ?? "command";
  const allowed = options.allowedExitCodes ?? [0];
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...HARDENED_CONFIG, ...arguments_],
      {
        cwd: options.cwd,
        env: environment,
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout, exitCode: 0 });
          return;
        }
        if (error.killed || error.signal !== null) {
          reject(new GitCommandError("timeout", subcommand));
          return;
        }
        if (typeof error.code === "number" && allowed.includes(error.code)) {
          resolve({ stdout, exitCode: error.code });
          return;
        }
        reject(new GitCommandError("failed", subcommand, httpStatusOf(stderr)));
      },
    );
    if (options.input !== undefined) {
      // A child that exits before reading its input must not turn into an unhandled stream error.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
}

/**
 * git's wording for an HTTP(S) answer. Most statuses print as "The requested URL returned error: NNN".
 * During smart-HTTP discovery a 404 prints as "repository '...' not found" instead, so that wording is
 * read as 404 as well. Other stderr text is not kept.
 */
function httpStatusOf(stderr: string | undefined): number | undefined {
  const text = stderr ?? "";
  const numeric = /The requested URL returned error: (\d{3})/u.exec(text);
  if (numeric?.[1] !== undefined) return Number(numeric[1]);
  return /^fatal: repository '[^']*' not found/mu.test(text) ? 404 : undefined;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isObjectId(value: string): boolean {
  return OBJECT_ID.test(value);
}

/**
 * Branches the runner may create or publish. Restricted to the `aidd/` namespace
 * and to names git itself would accept as a branch (no `..`, no empty or dot
 * components, no `.lock` suffix).
 */
export function isAllowedBranch(branch: string): boolean {
  if (!/^aidd\/[A-Za-z0-9._/-]+$/.test(branch)) return false;
  if (branch.includes("..") || branch.includes("//") || branch.endsWith("/") || branch.endsWith(".")) return false;
  if (branch.endsWith(".lock") || /(^|\/)\./.test(branch)) return false;
  return true;
}
