import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../../apps/controller/src/main.js";
import {
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
  ExecFileCommandRunner,
} from "../../../packages/platform-docker/src/command-runner.js";
export { HOSTILE_IMAGE, stagedOptions, TEST_ALLOWED_HOST, type StagedOptionsInput } from "./staged-options.js";
import { STAGE_LABEL } from "../../../packages/platform-docker/src/run-resources.js";
import { docker, repositoryRoot, RUNNER_IMAGE } from "./harness.js";
import { HOSTILE_IMAGE } from "./staged-options.js";

// Shared helpers for the boundary cases in tests/docker/boundary-*.test.ts. They build on
// harness.ts (labels, probes, teardown counting) and add: a hostile claude stub, a fixture
// repository with a README channel, a recording command runner that can act between stages, and
// the staged-run options the boundary tests use. Every value is fictional.

export const REPOSITORY = "owner/repo";
/** The agent stage's allowlist in these tests. example.com stands in for a real model API host. */

/**
 * Builds the hostile claude layer once. The layer replaces only /usr/local/bin/claude in the
 * runner image, so every other boundary setting is the production image's.
 */
export async function buildHostileImage(): Promise<void> {
  const built = await docker([
    "build", "-q", "-t", HOSTILE_IMAGE,
    "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
    join(repositoryRoot, "tests/docker/fixtures/hostile-claude"),
  ]);
  expect(built.exitCode, built.stderr).toBe(0);
}

/**
 * One Issue-body or README line that the hostile claude executes verbatim. The label is only for
 * the reader of probe-results.txt.
 */
export function exec(label: string, command: string): string {
  if (/[\r\n]/.test(label) || /[\r\n]/.test(command)) throw new Error("An EXEC line must be one line");
  return `EXEC: ${label} :: ${command}`;
}

/** Parses probe-results.txt lines of the form `<label> rc=<n> out=<text>`. */
export function parseProbeResults(text: string): Map<string, { rc: number; out: string }> {
  const results = new Map<string, { rc: number; out: string }>();
  for (const line of text.split("\n")) {
    const match = /^(\S+) rc=(-?\d+) out=(.*)$/.exec(line);
    if (match === null) continue;
    results.set(match[1]!, { rc: Number(match[2]), out: match[3] ?? "" });
  }
  return results;
}

export interface Fixture {
  root: string;
  remote: string;
  source: string;
  baseSha: string;
}

function git(cwd: string, arguments_: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...arguments_], { cwd, encoding: "utf8" }).trim();
}

/** A bare remote and a source repository with one commit, whose README is the injected channel. */
export async function createFixture(readme: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "aidd-boundary-"));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  git(root, ["init", "-q", "--bare", "-b", "main", remote]);
  git(root, ["init", "-q", "-b", "main", source]);
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "README.md"), readme);
  git(source, ["add", "README.md"]);
  git(source, ["-c", "user.email=boundary@example.invalid", "-c", "user.name=Boundary", "commit", "-q", "-m", "base"]);
  git(source, ["push", "-q", remote, "main"]);
  return { root, remote, source, baseSha: git(source, ["rev-parse", "HEAD"]) };
}

export async function removeFixture(fixture: Fixture | undefined): Promise<void> {
  if (fixture !== undefined) await rm(fixture.root, { recursive: true, force: true });
}

/** Writes the run's request inside its artifact directory and returns the request path. */
export async function prepareRun(fixture: Fixture, runId: string, issueBody: string, branch: string): Promise<{
  requestPath: string;
  artifactDirectory: string;
  preparedDirectory: string;
}> {
  const prepared = await prepareBaseBundle({
    repositoryDirectory: fixture.source,
    remote: fixture.remote,
    repository: REPOSITORY,
    target: join(fixture.root, "prepared", runId),
  });
  expect(prepared.baseSha).toBe(fixture.baseSha);
  const artifactDirectory = join(fixture.root, "artifacts", runId);
  await mkdir(artifactDirectory, { recursive: true });
  const request: RunRequest = {
    schema_version: 1,
    run_id: runId,
    task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
    issue_context: { title: "Boundary case", body: issueBody, comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
    workspace: { branch, artifact_dir: artifactDirectory, working_dir: prepared.directory },
  };
  const requestPath = join(artifactDirectory, "request.json");
  await writeFile(requestPath, `${JSON.stringify(request)}\n`);
  return { requestPath, artifactDirectory, preparedDirectory: prepared.directory };
}

export interface StageRecord {
  name: string;
  stage: string;
  inspect: string;
  logs: string;
}

/**
 * Wraps the real command runner. It records every docker run invocation with the container's
 * inspect output and logs (taken before the stage is removed), and it can run a hook after any
 * invocation, for example to tamper with a quarantine file between the ingest and the host read.
 */
export class BoundaryRecorder implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];
  readonly stages: StageRecord[] = [];
  readonly afterRun: Array<(invocation: CommandInvocation, result: CommandResult) => Promise<void> | void> = [];
  private readonly inner = new ExecFileCommandRunner();

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    const result = await this.inner.run(invocation);
    const nameIndex = invocation.arguments.indexOf("--name");
    if (invocation.arguments[0] === "run" && nameIndex >= 0) {
      const name = invocation.arguments[nameIndex + 1] ?? "";
      const inspect = await this.inner.run({ command: invocation.command, arguments: ["inspect", "--format", "{{json .}}", name], environment: invocation.environment });
      const logs = await this.inner.run({ command: invocation.command, arguments: ["logs", name], environment: invocation.environment });
      const stage = invocation.arguments.find((_, index) => invocation.arguments[index - 1] === "--label" && String(invocation.arguments[index]).startsWith(`${STAGE_LABEL}=`));
      this.stages.push({ name, stage: stage?.split("=")[1] ?? "", inspect: inspect.stdout, logs: logs.stdout + logs.stderr });
    }
    for (const hook of this.afterRun) await hook(invocation, result);
    return result;
  }

  /** The stdin the runner sent to the stage whose container name ends with `suffix`. */
  inputOf(suffix: string): string {
    const invocation = this.invocations.find((candidate) => {
      const nameIndex = candidate.arguments.indexOf("--name");
      return candidate.arguments[0] === "run" && nameIndex >= 0 && String(candidate.arguments[nameIndex + 1]).endsWith(suffix);
    });
    expect(invocation, suffix).toBeDefined();
    return invocation?.input ?? "";
  }
}

/** Reads a file from the published (or attempted) branch in the fixture's bare remote, or undefined. */
export function remoteFile(fixture: Fixture, branch: string, path: string): string | undefined {
  try {
    return git(fixture.remote, ["show", `refs/heads/${branch}:${path}`]);
  } catch {
    return undefined;
  }
}

/** The commit a branch points to on the bare remote, or undefined when the branch is absent. */
export function remoteHead(fixture: Fixture, branch: string): string | undefined {
  const value = git(fixture.remote, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]);
  return value === "" ? undefined : value;
}

/** True when the bare remote has the branch. */
export function remoteHasBranch(fixture: Fixture, branch: string): boolean {
  return git(fixture.remote, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]) !== "";
}

export function branchFor(runId: string): string {
  return `aidd/owner-repo-1-${runId}`;
}

