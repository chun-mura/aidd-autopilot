import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunRequest } from "@aidd-autopilot/contracts";
import type { IssueContext, IssueSource, PullRequestInput, SplitMessages, TaskRef } from "../../../packages/core/src/index.js";
import type { StagedRunnerOptions } from "../../../packages/platform-docker/src/index.js";
import type { ControllerConfig } from "../../../apps/controller/src/config.js";
import { DOCKER_ENABLED, PROXY_IMAGE, RUNNER_IMAGE, RUNTIME, dockerOk, fakeSecret, repositoryRoot } from "./harness.js";
import { testGitHubApp } from "../../../fixtures/github-app.js";

// Shared fixtures for the emergency-stop and credential-revocation drills. Everything here runs on a
// local bare remote with fake credentials; no GitHub or model API is contacted.

export const REPOSITORY = "owner/repo";
export const FUTURE = "2099-01-01T00:00:00Z";
export const PAST = "2001-01-01T00:00:00Z";
export const DRILL_IMAGE_PREFIX = "aidd-autopilot-runner:ops-drill-";

export { DOCKER_ENABLED, PROXY_IMAGE, RUNNER_IMAGE, RUNTIME, fakeSecret, repositoryRoot };

export interface DrillRepository {
  root: string;
  remote: string;
  source: string;
  baseSha: string;
}

export function git(cwd: string, arguments_: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...arguments_], { cwd, encoding: "utf8" }).trim();
}

/** A bare remote with one base commit on main, and a source clone that prepares the base bundle. */
export async function createDrillRepository(): Promise<DrillRepository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aidd-ops-drill-")));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  git(root, ["init", "-q", "--bare", "-b", "main", remote]);
  git(root, ["init", "-q", "-b", "main", source]);
  git(source, ["-c", "user.email=drill@example.invalid", "-c", "user.name=Drill", "commit", "--allow-empty", "-q", "-m", "base"]);
  git(source, ["push", "-q", remote, "main"]);
  return { root, remote, source, baseSha: git(source, ["rev-parse", "HEAD"]) };
}

export async function scratchDirectory(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

/** Builds the test-only runner image whose claude stub is the given fixture directory. */
export async function buildFixtureImage(tag: string, fixtureDirectory: string): Promise<void> {
  await dockerOk(["build", "-q", "-t", tag, "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`, fixtureDirectory]);
}

export function drillOptions(input: {
  image: string;
  artifactRoot: string;
  remote: string;
  expiresAt?: string;
  testing?: boolean;
}): StagedRunnerOptions & { runnerToken: string } {
  const runnerToken = fakeSecret();
  const expiresAt = input.expiresAt ?? FUTURE;
  return {
    runnerToken,
    image: input.image,
    proxyImage: PROXY_IMAGE,
    runtime: RUNTIME,
    artifactRoot: input.artifactRoot,
    egress: { deps: ["registry.npmjs.org"], agent: ["api.anthropic.com"], publish: ["github.com"] },
    limits: {
      cpus: 1,
      memory: "1g",
      pidsLimit: 256,
      workspaceSize: "256m",
      tmpSize: "64m",
      outputSize: "768m",
      maxArtifactBytes: 16 * 1024 * 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      maxArtifactFiles: 100,
      ingestTimeoutSeconds: 60,
    },
    modelToken: fakeSecret(),
    modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN",
    runnerGitHubCredential: async () => ({ token: runnerToken, expires_at: expiresAt }),
    revokeRunnerGitHubCredential: async () => undefined,
    testing: { localPublishRemote: input.remote },
  };
}

export function requestFor(runId: string, branch: string, artifactDirectory: string, workingDirectory: string, maxWallClockSeconds = 300): RunRequest {
  return {
    schema_version: 1,
    run_id: runId,
    task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
    issue_context: { title: "Drill", body: "Drill run", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 5, max_wall_clock_seconds: maxWallClockSeconds, max_attempts: 1 },
    workspace: { branch, artifact_dir: artifactDirectory, working_dir: workingDirectory },
  };
}

/** Issue port double that records every mutation. A pull request reaching it is a test failure. */
export class DrillIssueSource implements IssueSource {
  readonly blocked: Array<{ task: TaskRef; message: string; idempotencyKey: string }> = [];
  readonly pullRequests: PullRequestInput[] = [];
  readonly calls: string[] = [];

  constructor(private readonly queued: TaskRef) {}

  async listQueued(): Promise<TaskRef[]> { return this.blocked.length === 0 ? [this.queued] : []; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "Drill", body: "Drill run", comments: [] }; }
  async markQueued(): Promise<void> { this.calls.push("markQueued"); }
  async markRunning(): Promise<void> { this.calls.push("markRunning"); }
  async markNeedsInfo(): Promise<void> { this.calls.push("markNeedsInfo"); }
  async markBlocked(task: TaskRef, message: string, idempotencyKey: string): Promise<void> {
    this.calls.push("markBlocked");
    this.blocked.push({ task, message, idempotencyKey });
  }
  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
    this.calls.push("publishPullRequest");
    this.pullRequests.push(input);
    return "https://example.invalid/pull/1";
  }
  async markDone(): Promise<void> { this.calls.push("markDone"); }
  async markSplitProposed(): Promise<void> { this.calls.push("markSplitProposed"); }
}

export const DRILL_POLICY = { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };
export const DRILL_SPLIT_MESSAGES: SplitMessages = { pullRequest: () => ({ title: "drill", body: "drill" }), comment: () => "drill" };

/**
 * Container ids of one stage of a run. The proxy sidecar carries the same stage label, so the match
 * is on the container name, which ends with the stage name for stage containers only.
 */
export async function stageContainers(runId: string, stage: string): Promise<string[]> {
  const out = await dockerOk([
    "ps", "-a",
    "--filter", `label=dev.aidd-autopilot.run-id=${runId}`,
    "--filter", `label=dev.aidd-autopilot.stage=${stage}`,
    "--format", "{{.ID}} {{.Names}}",
  ]);
  return out.split("\n")
    .map((line) => line.trim().split(" "))
    .filter(([, name]) => name !== undefined && name.endsWith(`-${stage}`))
    .map(([id]) => id!);
}

export async function removeDirectory(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/**
 * Audit of a real run's data directory: every directory is owner-only (0700), every file is owner-only
 * (0600, or 0400 for the committed result and manifest), and no fake secret appears in any file.
 */
export async function expectOwnerOnlyTree(root: string, secrets: string[]): Promise<number> {
  const { lstat, readFile, readdir, stat } = await import("node:fs/promises");
  const { expect } = await import("vitest");
  const { join } = await import("node:path");
  let checked = 0;
  const visit = async (directory: string): Promise<void> => {
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      const metadata = await lstat(path);
      const mode = metadata.mode & 0o777;
      if (metadata.isDirectory()) {
        expect(mode, path).toBe(0o700);
        checked += 1;
        await visit(path);
      } else if (metadata.isFile()) {
        expect([0o600, 0o400], path).toContain(mode);
        checked += 1;
        const text = await readFile(path, "utf8").catch(() => "");
        for (const secret of secrets) expect(text, path).not.toContain(secret);
      } else {
        throw new Error(`unexpected non-regular entry in the data directory: ${path}`);
      }
    }
  };
  expect((await stat(root)).isDirectory()).toBe(true);
  await visit(root);
  return checked;
}

/** The controller configuration a drill uses. Fake credentials, a local remote, and the given runner image. */
export function drillConfig(dataDirectory: string, repository: DrillRepository, runnerImage: string): ControllerConfig {
  return {
    repositories: [REPOSITORY],
    githubApp: testGitHubApp(),
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage,
    repositoryWorkspaces: { [REPOSITORY]: repository.source },
    repositoryModelDataPolicies: { [REPOSITORY]: DRILL_POLICY },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: PROXY_IMAGE,
    containerRuntime: RUNTIME,
    containerCpus: 1,
    containerMemory: "1g",
    containerPidsLimit: 256,
    workspaceSize: "256m",
    tmpSize: "64m",
    outputSize: "768m",
    maxArtifactBytes: 16 * 1024 * 1024,
    maxBundleBytes: 512 * 1024 * 1024,
    maxArtifactFiles: 100,
    ingestTimeoutSeconds: 60,
    maxConcurrentRuns: 1,
    limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
  } as ControllerConfig;
}

/**
 * The local image ID of a tag, in the `sha256:<hex>` form the production release gate accepts as a
 * digest pin. The drills use it so that a child process can pass the same gates as production.
 */
export async function imageIdOf(tag: string): Promise<string> {
  return (await dockerOk(["image", "inspect", "--format", "{{.Id}}", tag])).trim();
}
