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
  FileRunStore,
  type IssueContext,
  type IssueSource,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { GitHubIssueSource } from "@aidd-autopilot/adapter-github";
import { DockerRunnerLauncher } from "@aidd-autopilot/platform-docker";
import { EgressProxy } from "@aidd-autopilot/platform-docker/egress-proxy";
import { loadConfig, type ControllerConfig } from "./config.js";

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

export interface MigrationArtifact {
  terminal_status: string;
  pr_body: string | null;
  total_cost: number;
  validation_summary: string;
}

export interface ArtifactComparison {
  equal: boolean;
  mismatches: Array<{ field: "terminal_status" | "pr_body" | "total_cost" | "validation_summary"; legacy: unknown; controller: unknown }>;
}

export async function compareArtifacts(legacyPath: string, controllerPath: string): Promise<ArtifactComparison> {
  const legacy = await readMigrationArtifact(legacyPath);
  const controller = await readMigrationArtifact(controllerPath);
  const mismatches: ArtifactComparison["mismatches"] = [];
  for (const field of ["terminal_status", "pr_body", "total_cost", "validation_summary"] as const) {
    if (legacy[field] !== controller[field]) mismatches.push({ field, legacy: legacy[field], controller: controller[field] });
  }
  return { equal: mismatches.length === 0, mismatches };
}

async function readMigrationArtifact(path: string): Promise<MigrationArtifact> {
  const metadata = await lstat(path);
  if (metadata.isDirectory()) return readLegacyArtifactDirectory(path);
  let value: unknown;
  try { value = JSON.parse(await readFile(path, "utf8")) as unknown; } catch (error: unknown) {
    throw new Error(`Migration artifact is not readable JSON: ${path}`, { cause: error });
  }
  if (typeof value !== "object" || value === null) throw new Error(`Invalid migration artifact: ${path}`);
  const artifact = value as Record<string, unknown>;
  if (typeof artifact.status === "string" && isRecord(artifact.artifacts)) {
    const nativeArtifacts = artifact.artifacts;
    const rawTotalCost = nativeArtifacts.total_cost ?? 0;
    const totalCost = typeof rawTotalCost === "string" ? Number(rawTotalCost) : rawTotalCost;
    if ((nativeArtifacts.pr_body !== undefined && typeof nativeArtifacts.pr_body !== "string")
      || typeof totalCost !== "number" || !Number.isFinite(totalCost)
      || (nativeArtifacts.validation_summary !== undefined
        && (typeof nativeArtifacts.validation_summary !== "string" || nativeArtifacts.validation_summary.length === 0))) {
      throw new Error(`Invalid controller result for migration comparison: ${path}`);
    }
    const terminalStatus = normalizeTerminalStatus(artifact.status);
    return {
      terminal_status: terminalStatus,
      pr_body: nativeArtifacts.pr_body ?? null,
      total_cost: totalCost,
      validation_summary: typeof nativeArtifacts.validation_summary === "string"
        ? nativeArtifacts.validation_summary
        : terminalStatus,
    };
  }
  if (typeof artifact.terminal_status !== "string" || artifact.terminal_status.length === 0
    || (artifact.pr_body !== null && typeof artifact.pr_body !== "string")
    || typeof artifact.total_cost !== "number" || !Number.isFinite(artifact.total_cost)
    || typeof artifact.validation_summary !== "string" || artifact.validation_summary.length === 0) {
    throw new Error(`Invalid migration artifact: ${path}`);
  }
  return {
    terminal_status: normalizeTerminalStatus(artifact.terminal_status),
    pr_body: artifact.pr_body,
    total_cost: artifact.total_cost,
    validation_summary: artifact.validation_summary,
  };
}

async function readLegacyArtifactDirectory(directory: string): Promise<MigrationArtifact> {
  const finalized = await readOptionalText(join(directory, "FINALIZED"));
  const driverLog = await readOptionalText(join(directory, "driver.log"));
  const containerLog = await readOptionalText(join(directory, "container.log"));
  if (finalized === undefined && driverLog === undefined && containerLog === undefined) {
    throw new Error(`Legacy migration artifacts are incomplete: ${directory}`);
  }
  const usage = await readOptionalJson(join(directory, "usage.json"));
  const verification = await readOptionalJson(join(directory, "verify_result.json"));
  if ((usage !== undefined && (!isRecord(usage) || typeof usage.total_usd !== "number" || !Number.isFinite(usage.total_usd)))
    || (verification !== undefined && (!isRecord(verification) || typeof verification.details !== "string" || verification.details.length === 0))) {
    throw new Error(`Legacy migration artifacts are invalid: ${directory}`);
  }
  const terminalStatus = normalizeTerminalStatus(finalized?.trim() ?? "blocked");
  const prBody = await readOptionalText(join(directory, "pr_body.md")) ?? null;
  return {
    terminal_status: terminalStatus,
    pr_body: prBody,
    total_cost: isRecord(usage) && typeof usage.total_usd === "number" ? usage.total_usd : 0,
    validation_summary: isRecord(verification) && typeof verification.details === "string"
      ? verification.details
      : terminalStatus,
  };
}

async function readOptionalText(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); } catch (error: unknown) {
    if (isErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function readOptionalJson(path: string): Promise<unknown | undefined> {
  const text = await readOptionalText(path);
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as unknown; } catch (error: unknown) {
    throw new Error(`Legacy migration artifact is not valid JSON: ${path}`, { cause: error });
  }
}

function normalizeTerminalStatus(status: string): string {
  if (status === "done" || status === "aidd:done") return "succeeded";
  if (status === "dry-run") return "succeeded";
  if (status === "needs-info" || status === "aidd:needs-info") return "needs_info";
  if (status.startsWith("aidd:")) return status.slice("aidd:".length);
  return status;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class FileRunArtifacts implements RunArtifacts {
  constructor(private readonly root: string) {}

  async writeRequest(request: RunRequest): Promise<string> {
    const directory = join(this.root, request.run_id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const path = join(directory, "request.json");
    await writeOwnerOnlyJson(path, request);
    return path;
  }

  async readResult(runId: string): Promise<unknown> {
    return JSON.parse(await readFile(join(this.root, runId, "result.json"), "utf8")) as unknown;
  }

  async writeResult(result: RunResult): Promise<void> {
    await writeOwnerOnlyJson(join(this.root, result.run_id, "result.json"), result);
  }
}

interface ControllerSystem {
  controller: Controller;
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
    domains: [...DEFAULT_EGRESS_DOMAINS, ...config.egressAllowlist],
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
    createRunId: randomUUID,
  });
  return { controller, stateDirectory, ...(shadow === undefined ? {} : { shadow }) };
}

export interface CliDependencies {
  configPath?: string;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  load?: (path: string) => Promise<ControllerConfig>;
  compose?: (config: ControllerConfig, shadowMode: boolean) => ControllerSystem;
}

export async function runCli(arguments_: string[], dependencies: CliDependencies = {}): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const command = arguments_[0];
  if (command === "compare") {
    const legacyPath = arguments_[1];
    const controllerPath = arguments_[2];
    if (legacyPath === undefined || controllerPath === undefined) return usage(stderr);
    try {
      const comparison = await compareArtifacts(legacyPath, controllerPath);
      stdout.write(`${JSON.stringify(comparison)}\n`);
      return comparison.equal ? 0 : 3;
    } catch (error: unknown) {
      stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  if (command !== "tick" && command !== "dry-run" && command !== "status") return usage(stderr);
  try {
    const path = dependencies.configPath ?? process.env.AIDD_AUTOPILOT_CONFIG ?? join(homedir(), ".aidd-autopilot", "config.json");
    const config = await (dependencies.load ?? loadConfig)(path);
    await ensureControllerDataDirectory(config.dataDirectory);
    if (command !== "status") {
      await Promise.all(config.repositories.map((repository) => verifyWorkspaceRepository(config.repositoryWorkspaces[repository]!, repository)));
    }
    const system = (dependencies.compose ?? composeController)(config, command === "dry-run");
    if (command === "status") {
      stdout.write(`${JSON.stringify(await readStatuses(system.stateDirectory))}\n`);
    } else {
      if (command === "tick") {
        await withTickLock(config.dataDirectory, async () => {
          await reconcileBeforeTick(system.controller, await readStatuses(system.stateDirectory));
        });
      }
      else await system.controller.tick();
      if (system.shadow !== undefined) {
        const latest = (await readStatuses(system.stateDirectory)).at(-1);
        if (latest?.result !== undefined && latest.request !== undefined) {
          const projection = projectRunResult(latest.result);
          await writeOwnerOnlyJson(join(latest.request.workspace.artifact_dir, "predicted-result.json"), projection);
          stdout.write(`${JSON.stringify(projection)}\n`);
        } else {
          stdout.write(`${JSON.stringify(system.shadow.predictedTerminalResult())}\n`);
        }
      }
    }
    return 0;
  } catch (error: unknown) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export function projectRunResult(result: RunResult): MigrationArtifact {
  const totalCost = Number(result.artifacts.total_cost ?? "0");
  const validationSummary = result.artifacts.validation_summary
    ?? result.status;
  return {
    terminal_status: normalizeTerminalStatus(result.status),
    pr_body: result.artifacts.pr_body ?? null,
    total_cost: Number.isFinite(totalCost) ? totalCost : 0,
    validation_summary: validationSummary,
  };
}

interface TickLockOwner { pid: number; token: string }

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

export async function reconcileBeforeTick(
  controller: Pick<Controller, "reconcile" | "retry" | "tick">,
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state">>,
): Promise<void> {
  for (const record of records) {
    if (record.state === "starting" || record.state === "running" || record.state === "collecting") {
      await controller.reconcile(record.run_id);
    } else if (record.state === "retry_wait") {
      await controller.retry(record.run_id);
    }
  }
  await controller.tick();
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

export async function withTickLock(directory: string, action: () => Promise<void>): Promise<boolean> {
  await ensureControllerDataDirectory(directory);
  const lockDirectory = join(directory, "tick.lock");
  const token = randomUUID();
  if (!await acquireTickLock(lockDirectory, { pid: process.pid, token })) return false;
  try {
    if (!await lockIsOwned(lockDirectory, token)) return false;
    await action();
    return true;
  } finally {
    await releaseTickLock(lockDirectory, token);
  }
}

async function acquireTickLock(lockDirectory: string, owner: TickLockOwner): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pendingDirectory = `${lockDirectory}.pending.${owner.token}`;
    try {
      await mkdir(pendingDirectory, { mode: 0o700 });
      await writeOwnerOnlyJson(join(pendingDirectory, "owner.json"), owner);
      await rename(pendingDirectory, lockDirectory);
      return true;
    } catch (error: unknown) {
      await rm(pendingDirectory, { recursive: true, force: true });
      if (!isErrorCode(error, "EEXIST") && !isErrorCode(error, "ENOTEMPTY")) throw error;
      const existing = await readTickLockOwner(lockDirectory);
      if (existing === undefined || processIsAlive(existing.pid)) return false;
      const quarantine = `${lockDirectory}.stale.${owner.token}`;
      try { await rename(lockDirectory, quarantine); } catch (renameError: unknown) {
        if (isErrorCode(renameError, "ENOENT") || isErrorCode(renameError, "EEXIST")) return false;
        throw renameError;
      }
      const quarantined = await readTickLockOwner(quarantine);
      if (quarantined?.token !== existing.token) {
        try { await rename(quarantine, lockDirectory); } catch { /* A current owner will fail closed on its ownership check. */ }
        return false;
      }
      await rm(quarantine, { recursive: true });
    }
  }
  return false;
}

async function releaseTickLock(lockDirectory: string, token: string): Promise<void> {
  if (!await lockIsOwned(lockDirectory, token)) return;
  const quarantine = `${lockDirectory}.release.${token}`;
  try { await rename(lockDirectory, quarantine); } catch (error: unknown) {
    if (isErrorCode(error, "ENOENT")) return;
    throw error;
  }
  if ((await readTickLockOwner(quarantine))?.token === token) await rm(quarantine, { recursive: true });
  else {
    try { await rename(quarantine, lockDirectory); } catch { /* Preserve the unexpected owner where possible. */ }
  }
}

async function lockIsOwned(lockDirectory: string, token: string): Promise<boolean> {
  return (await readTickLockOwner(lockDirectory))?.token === token;
}

async function readTickLockOwner(lockDirectory: string): Promise<TickLockOwner | undefined> {
  try {
    const value = JSON.parse(await readFile(join(lockDirectory, "owner.json"), "utf8")) as unknown;
    if (typeof value !== "object" || value === null) return undefined;
    const owner = value as Record<string, unknown>;
    return typeof owner.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.token === "string"
      ? { pid: owner.pid, token: owner.token }
      : undefined;
  } catch (error: unknown) {
    if (isErrorCode(error, "ENOENT") || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: unknown) { return !isErrorCode(error, "ESRCH"); }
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
  output.write("Usage: aidd-autopilot controller <tick|status|dry-run|compare LEGACY CONTROLLER>\n");
  return 2;
}

const invokedPath = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;
if (invokedPath === import.meta.url) process.exitCode = await runCli(process.argv.slice(2));
