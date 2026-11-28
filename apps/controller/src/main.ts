import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateRunRequest, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import {
  Controller,
  FileRunArtifacts,
  FileRunStore,
  type PullRequestPolicySource,
  type IssueContext,
  type IssueSource,
  type PullRequestInput,
  type RunRecord,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { GITHUB_PULL_REQUEST_BASE_BRANCH, GitHubBranchProtection, GitHubIssueSource } from "@aidd-autopilot/adapter-github";
import { DockerRunnerLauncher } from "@aidd-autopilot/platform-docker";
import { EgressProxy } from "@aidd-autopilot/platform-docker/egress-proxy";
import { assertContainerRuntimeAvailable, assertProductionReleaseConfig, loadConfig, type ControllerConfig } from "./config.js";
import { withProcessLock, type ProcessLockOptions } from "./process-lock.js";

const DEFAULT_EGRESS_DOMAINS = readFileSync(
  new URL("../../../config/egress-default-domains.txt", import.meta.url),
  "utf8",
).split(/\s+/).filter((domain) => domain.length > 0);

export function controllerDefaultEgressDomains(): string[] {
  return [...DEFAULT_EGRESS_DOMAINS];
}

export interface PredictedTerminalResult {
  state: "succeeded" | "needs_info" | "blocked" | undefined;
  pr_body?: string;
  questions?: string[];
  message?: string;
}

export interface ShadowProjection {
  terminal_status: string;
  pr_body: string | null;
  total_cost: number;
  validation_summary: string;
}

export class ShadowIssueSource implements IssueSource {
  private predicted: PredictedTerminalResult = { state: undefined };

  constructor(private readonly source: Pick<IssueSource, "listQueued" | "listResumable" | "questionRoundCount" | "fetchContext">) {}

  listQueued(): Promise<TaskRef[]> { return this.source.listQueued(); }
  listResumable(): Promise<TaskRef[]> { return this.source.listResumable(); }
  questionRoundCount(task: TaskRef): Promise<number> { return this.source.questionRoundCount(task); }
  fetchContext(task: TaskRef): Promise<IssueContext> { return this.source.fetchContext(task); }
  async markQueued(_task: TaskRef): Promise<void> {}
  async markRunning(_task: TaskRef): Promise<void> {}
  async markNeedsInfo(_task: TaskRef, questions: string[]): Promise<void> { this.predicted = { state: "needs_info", questions: [...questions] }; }
  async markBlocked(_task: TaskRef, message: string): Promise<void> { this.predicted = { state: "blocked", message }; }
  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
    this.predicted = { state: "succeeded", pr_body: input.body };
    return `shadow://pull-request/${encodeURIComponent(input.idempotency_key)}`;
  }
  async markDone(_task: TaskRef, _pullRequestUrl: string, _idempotencyKey: string): Promise<void> {}
  predictedTerminalResult(): PredictedTerminalResult { return structuredClone(this.predicted); }
}

interface ControllerSystem {
  controller: Controller;
  pullRequestPolicy: PullRequestPolicySource;
  stateDirectory: string;
  shadow?: ShadowIssueSource;
}

class MappedDockerRunnerLauncher implements RunnerLauncher {
  private readonly launchers = new Map<string, DockerRunnerLauncher>();

  constructor(
    private readonly config: ControllerConfig,
    private readonly egressProxy: EgressProxy,
    private readonly shadowMode: boolean,
    private readonly workspaceManager: GitWorkspaceManager,
  ) {}

  async launch(requestPath: string): Promise<{ run_id: string }> {
    let value: unknown;
    try { value = JSON.parse(await readFile(requestPath, "utf8")) as unknown; } catch { throw new Error("Controller request is not readable JSON"); }
    const validated = validateRunRequest(value);
    if (!validated.ok) throw new Error(`Invalid controller request: ${validated.errors.join("; ")}`);
    const request = validated.value;
    const expectedWorkspace = this.workspaceManager.pathForRun(request.run_id);
    if (request.workspace.working_dir !== expectedWorkspace) throw new Error("Run request does not use its dedicated workspace");
    const workspace = await this.workspaceManager.prepare({
      repository: request.task.repository,
      runId: request.run_id,
      branch: request.workspace.branch,
    });
    const launcher = this.launcherFor(workspace);
    try {
      return await launcher.launch(requestPath);
    } catch (error: unknown) {
      await this.workspaceManager.cleanup(request.run_id);
      throw error;
    }
  }

  collect(run: { run_id: string }): Promise<unknown> {
    return this.runnerFor(run.run_id).collect(run);
  }

  async cleanup(run: { run_id: string }): Promise<void> {
    await this.runnerFor(run.run_id).cleanup(run);
    await this.workspaceManager.cleanup(run.run_id);
    this.launchers.delete(this.workspaceManager.pathForRun(run.run_id));
  }

  private runnerFor(runId: string): DockerRunnerLauncher {
    return this.launcherFor(this.workspaceManager.pathForRun(runId));
  }

  private launcherFor(targetWorkDirectory: string): DockerRunnerLauncher {
    let launcher = this.launchers.get(targetWorkDirectory);
    if (launcher !== undefined) return launcher;
    launcher = new DockerRunnerLauncher({
      image: this.config.runnerImage,
      targetWorkDirectory,
      egressProxy: this.egressProxy,
      egressMode: this.config.egress,
      shadowMode: this.shadowMode,
      runtime: this.config.containerRuntime,
      memory: this.config.containerMemory,
      pidsLimit: this.config.containerPidsLimit,
      environment: {
        ...process.env,
        AIDD_CONTROLLER_RUNNER_GITHUB_TOKEN: this.config.runnerGithubToken,
        AIDD_CONTROLLER_RUNNER_MODEL_TOKEN: this.config.runnerModelToken,
      },
      runnerGitHubCredential: "AIDD_CONTROLLER_RUNNER_GITHUB_TOKEN",
      runnerModelCredential: "AIDD_CONTROLLER_RUNNER_MODEL_TOKEN",
      modelCredentialEnvironmentName: this.config.runnerModelAuthMode === "oauth" ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY",
    });
    this.launchers.set(targetWorkDirectory, launcher);
    return launcher;
  }
}

export class GitWorkspaceManager {
  constructor(
    private readonly sourceWorkspaces: Readonly<Record<string, string>>,
    private readonly root: string,
  ) {}

  pathForRun(runId: string): string {
    const digest = createHash("sha256").update(runId).digest("hex").slice(0, 16);
    const prefix = runId.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 48) || "run";
    return join(this.root, `${prefix}-${digest}`);
  }

  async prepare(input: { repository: string; runId: string; branch: string }): Promise<string> {
    const source = this.sourceWorkspaces[input.repository];
    if (source === undefined) throw new Error(`No workspace mapping for repository ${input.repository}`);
    await verifyWorkspaceRepository(source, input.repository);
    const target = this.pathForRun(input.runId);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
    try {
      const remote = (await executeFile("git", ["-C", source, "remote", "get-url", "origin"])).trim();
      await executeFile("git", ["clone", "--no-local", "--no-checkout", source, target]);
      await executeFile("git", ["-C", target, "remote", "set-url", "origin", remote]);
      const branchExists = await executeFile("git", ["-C", target, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${input.branch}`])
        .then(() => true)
        .catch(() => false);
      await executeFile("git", branchExists
        ? ["-C", target, "checkout", "-b", input.branch, `origin/${input.branch}`]
        : ["-C", target, "checkout", "-b", input.branch, "origin/HEAD"]);
      await verifyWorkspaceRepository(target, input.repository);
      return target;
    } catch (error: unknown) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
  }

  async cleanup(runId: string): Promise<void> {
    await rm(this.pathForRun(runId), { recursive: true, force: true });
  }
}

export function composeController(config: ControllerConfig, shadowMode = false): ControllerSystem {
  const productionIssue = new GitHubIssueSource({ repositories: config.repositories, token: config.controllerGithubToken });
  const branchProtection = new GitHubBranchProtection({ token: config.controllerGithubToken });
  const shadow = shadowMode ? new ShadowIssueSource(productionIssue) : undefined;
  const issue = shadow ?? productionIssue;
  const modeDirectory = shadowMode ? "shadow" : "production";
  const stateDirectory = join(config.dataDirectory, modeDirectory, "runs");
  const artifactRoot = join(config.dataDirectory, modeDirectory, "artifacts");
  const workspaceManager = new GitWorkspaceManager(
    config.repositoryWorkspaces,
    join(config.dataDirectory, modeDirectory, "workspaces"),
  );
  const artifacts = new FileRunArtifacts(artifactRoot);
  const egressProxy = new EgressProxy({
    // Stage-scoped proxies are wired by the runner workstream; until then every stage shares one proxy.
    domains: [
      ...DEFAULT_EGRESS_DOMAINS,
      ...config.egressAllowlist.deps,
      ...config.egressAllowlist.agent,
      ...config.egressAllowlist.publish,
    ],
    image: config.proxyImage,
    runtime: config.containerRuntime,
  });
  const runner = new MappedDockerRunnerLauncher(config, egressProxy, shadowMode, workspaceManager);
  const controller = new Controller({
    issue,
    runner,
    store: new FileRunStore(stateDirectory),
    artifacts,
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: config.runnerImage.slice(config.runnerImage.lastIndexOf("@") + 1),
    adapterVersions: { issue: "github-0.1.0", runner: shadowMode ? "shadow-0.1.0" : "docker-0.1.0" },
    limits: config.limits,
    workspace: (task, runId) => ({
      working_dir: workspaceManager.pathForRun(runId),
      branch: `aidd/${task.repository.replaceAll("/", "-")}-issue-${task.issue_number}-${runId}`,
      artifact_dir: join(artifactRoot, runId),
    }),
    modelDataPolicy: (repository) => config.repositoryModelDataPolicies[repository],
    createRunId: randomUUID,
  });
  return { controller, pullRequestPolicy: branchProtection, stateDirectory, ...(shadow === undefined ? {} : { shadow }) };
}

export interface CliDependencies {
  configPath?: string;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  load?: (path: string) => Promise<ControllerConfig>;
  compose?: (config: ControllerConfig, shadowMode: boolean) => ControllerSystem;
  now?: () => Date;
}

export async function runCli(arguments_: string[], dependencies: CliDependencies = {}): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const command = arguments_[0];
  if (command !== "tick" && command !== "dry-run" && command !== "status") return usage(stderr);
  try {
    const path = dependencies.configPath ?? process.env.AIDD_AUTOPILOT_CONFIG ?? join(homedir(), ".aidd-autopilot", "config.json");
    const config = await (dependencies.load ?? loadConfig)(path);
    await ensureControllerDataDirectory(config.dataDirectory);
    const system = (dependencies.compose ?? composeController)(config, command === "dry-run");
    if (command === "status") {
      stdout.write(`${JSON.stringify(await readStatuses(system.stateDirectory))}\n`);
    } else {
      const runFailures: string[] = [];
      try {
        // dry-run is the same tick against shadow adapters: same lock, same gates, same recovery order.
        await withTickLock(config.dataDirectory, () => gatedTick(system, config, dependencies.now ?? (() => new Date()), runFailures));
      } catch (error: unknown) {
        if (system.shadow !== undefined) await persistShadowPrediction(system);
        throw error;
      }
      if (system.shadow !== undefined) {
        const projection = await persistShadowPrediction(system);
        stdout.write(`${JSON.stringify(projection ?? system.shadow.predictedTerminalResult())}\n`);
      }
      for (const message of runFailures) stderr.write(`${message}\n`);
      if (runFailures.length > 0) return 1;
    }
    return 0;
  } catch (error: unknown) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function gatedTick(
  system: ControllerSystem,
  config: ControllerConfig,
  now: () => Date,
  runFailures: string[],
): Promise<void> {
  // Recovery runs before the gates so terminal cleanup proceeds even while dispatch is refused.
  runFailures.push(...(await reconcileExistingRuns(system.controller, await readStatuses(system.stateDirectory))).map(describeRunFailure));
  assertProductionReleaseConfig(config, now());
  await assertContainerRuntimeAvailable(config.containerRuntime);
  await Promise.all(config.repositories.map((repository) => verifyWorkspaceRepository(config.repositoryWorkspaces[repository]!, repository)));
  await Promise.all(config.repositories.map((repository) => system.pullRequestPolicy.assertPullRequestRequired(
    repository,
    GITHUB_PULL_REQUEST_BASE_BRANCH,
  )));
  runFailures.push(...(await resumeRetryWaitRuns(system.controller, await readStatuses(system.stateDirectory))).map(describeRunFailure));
  await system.controller.tick();
}

function describeRunFailure({ run_id, error }: RunFailure): string {
  return `run ${run_id}: ${error instanceof Error ? error.message : String(error)}`;
}

async function persistShadowPrediction(system: ControllerSystem): Promise<ShadowProjection | undefined> {
  if (system.shadow === undefined) return undefined;
  const latest = (await readStatuses(system.stateDirectory)).at(-1);
  if (latest?.request === undefined) return undefined;
  const predicted = system.shadow.predictedTerminalResult();
  const terminalStatus = latest.result === undefined
    ? predicted.state ?? terminalState(latest.state) ?? "blocked"
    : undefined;
  const projection = latest.result === undefined
    ? {
      terminal_status: terminalStatus ?? "blocked",
      pr_body: predicted.pr_body ?? null,
      total_cost: latest.consumed_usd ?? 0,
      validation_summary: terminalStatus ?? "blocked",
    }
    : projectRunResult(latest.result);
  await writeOwnerOnlyJson(join(latest.request.workspace.artifact_dir, "predicted-result.json"), projection);
  return projection;
}

function terminalState(state: RunRecord["state"]): ShadowProjection["terminal_status"] | undefined {
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed" ? state : undefined;
}

export function projectRunResult(result: RunResult): ShadowProjection {
  const totalCost = Number(result.artifacts.total_cost ?? "0");
  const validationSummary = result.artifacts.validation_summary
    ?? result.status;
  return {
    terminal_status: result.status,
    pr_body: result.artifacts.pr_body ?? null,
    total_cost: Number.isFinite(totalCost) ? totalCost : 0,
    validation_summary: validationSummary,
  };
}

export type TickLockOptions = ProcessLockOptions;

export async function ensureControllerDataDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (metadata.isSymbolicLink()) throw new Error("Controller data directory must not be a symbolic link");
  if (!metadata.isDirectory()) throw new Error("Controller data directory must be a directory");
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) {
    throw new Error("Controller data directory must be owned by the controller user");
  }
  if (await realpath(directory) !== resolve(directory)) {
    throw new Error("Controller data directory path must not contain symbolic links");
  }
  await verifyTrustedAncestors(resolve(directory));
  await chmod(directory, 0o700);
}

async function verifyTrustedAncestors(directory: string): Promise<void> {
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (let ancestor = dirname(directory); ; ancestor = dirname(ancestor)) {
    const metadata = await lstat(ancestor);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error("Controller data directory ancestors must be real directories");
    }
    if ((metadata.mode & 0o022) !== 0) {
      throw new Error("Controller data directory ancestors must not be group/other writable");
    }
    if (currentUid !== undefined && metadata.uid !== currentUid && metadata.uid !== 0) {
      throw new Error("Controller data directory ancestors must be owned by root or the controller user");
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) return;
  }
}

export async function verifyWorkspaceRepository(directory: string, repository: string): Promise<void> {
  const remote = (await executeFile("git", ["-C", directory, "remote", "get-url", "origin"])).trim();
  const actualRepository = githubRepositoryFromRemote(remote);
  if (actualRepository === undefined || actualRepository.toLowerCase() !== repository.toLowerCase()) {
    throw new Error(`Target workspace origin does not match configured repository ${repository}`);
  }
}

export interface RunFailure {
  run_id: string;
  error: unknown;
}

/** Reconciles every run that needs it. One run's failure is returned, never allowed to stop the others. */
export async function reconcileExistingRuns(
  controller: Pick<Controller, "reconcile">,
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state" | "runner_cleanup_completed" | "pending_notice">>,
): Promise<RunFailure[]> {
  const failures: RunFailure[] = [];
  for (const record of records) {
    const needsReconcile = record.state === "starting"
      || record.state === "running"
      || record.state === "collecting"
      || record.runner_cleanup_completed === false
      || record.pending_notice !== undefined;
    if (!needsReconcile) continue;
    try {
      await controller.reconcile(record.run_id);
    } catch (error: unknown) {
      failures.push({ run_id: record.run_id, error });
    }
  }
  return failures;
}

export async function resumeRetryWaitRuns(
  controller: Pick<Controller, "retry">,
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state">>,
): Promise<RunFailure[]> {
  const failures: RunFailure[] = [];
  for (const record of records) {
    if (record.state !== "retry_wait") continue;
    try {
      await controller.retry(record.run_id);
    } catch (error: unknown) {
      failures.push({ run_id: record.run_id, error });
    }
  }
  return failures;
}

function githubRepositoryFromRemote(remote: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(remote);
  return match?.[1];
}

function executeFile(command: string, arguments_: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(command, arguments_, (error, stdout, stderr) => {
      if (error === null) resolveOutput(stdout);
      else reject(new Error(stderr.trim() || error.message));
    });
  });
}

export async function withTickLock(
  directory: string,
  action: () => Promise<void>,
  options: TickLockOptions = {},
): Promise<boolean> {
  await ensureControllerDataDirectory(directory);
  const result = await withProcessLock(directory, "tick.lock", action, options);
  return result.acquired;
}

function isErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

async function readStatuses(directory: string): Promise<RunRecord[]> {
  try {
    const records = await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".json")).map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8")) as RunRecord));
    return records.sort((first, second) => first.state_changed_at.localeCompare(second.state_changed_at));
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeOwnerOnlyJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(`${JSON.stringify(value)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
}

function usage(output: NodeJS.WritableStream): number {
  output.write("Usage: aidd-autopilot controller <tick|status|dry-run>\n");
  return 2;
}

const invokedPath = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;
if (invokedPath === import.meta.url) process.exitCode = await runCli(process.argv.slice(2));
