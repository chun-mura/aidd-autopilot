import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const AUTHOR_ENV = {
  GIT_AUTHOR_NAME: "Fixture Author",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture Author",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

export function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", ...AUTHOR_ENV },
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  }).trim();
}

export function realGitPath(): string {
  return execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
}

export async function temporaryDirectory(roots: string[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-runner-test-"));
  roots.push(directory);
  return directory;
}

/** Creates a repository with one base commit on main and returns its SHA. */
export async function makeRepository(directory: string): Promise<{ base: string }> {
  await mkdir(directory, { recursive: true });
  git(directory, ["init", "-q", "-b", "main"]);
  await writeFile(join(directory, "README.md"), "base\n");
  git(directory, ["add", "README.md"]);
  git(directory, ["commit", "-q", "-m", "base"]);
  return { base: git(directory, ["rev-parse", "HEAD"]) };
}

export async function commitFile(directory: string, path: string, contents: string | Buffer, message: string): Promise<string> {
  await mkdir(join(directory, path, ".."), { recursive: true });
  await writeFile(join(directory, path), contents);
  git(directory, ["add", path]);
  git(directory, ["commit", "-q", "-m", message]);
  return git(directory, ["rev-parse", "HEAD"]);
}

/**
 * Installs a `git` shim first on PATH. It appends each invocation's argv (NUL
 * separated, one record per line) and the GIT_* environment to a log, then runs
 * the real git. `sleepSeconds` makes every call sleep first (timeout tests).
 */
export async function installGitShim(
  directory: string,
  options: { sleepSeconds?: number } = {},
): Promise<{ binDirectory: string; logPath: string; PATH: string }> {
  const binDirectory = join(directory, "shim-bin");
  await mkdir(binDirectory, { recursive: true });
  const logPath = join(directory, "git-calls.log");
  const realGit = realGitPath();
  const sleep = options.sleepSeconds === undefined ? "" : `sleep ${options.sleepSeconds}\n`;
  const script = [
    "#!/bin/sh",
    sleep.trimEnd(),
    `{ printf 'ARGV'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; env | grep '^GIT_' | sed 's/^/ENV\\t/'; printf 'PUBLISH_TOKEN\\t%s\\n' "\${AIDD_PUBLISH_TOKEN-}"; } >> '${logPath}'`,
    `exec '${realGit}' "$@"`,
  ].filter((line) => line.length > 0).join("\n");
  const shimPath = join(binDirectory, "git");
  await writeFile(shimPath, `${script}\n`);
  await chmod(shimPath, 0o755);
  return { binDirectory, logPath, PATH: `${binDirectory}:${process.env.PATH ?? ""}` };
}

export async function readShimLog(logPath: string): Promise<string> {
  try {
    return await readFile(logPath, "utf8");
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

export async function removeDirectories(roots: string[]): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}
