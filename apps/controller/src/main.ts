import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { access, chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { knowledgeBranchFor, validateRunRequest, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import {
  AutomationScheduler,
  Controller,
  DEFAULT_HOST_AUTOMATION_LIMITS,
  budgetLedgerFor,
  defaultFollowUpPolicy,
  FileFollowUpLedgerStore,
  FileRunArtifacts,
  FileRunStore,
  hasAutomationCap,
  holdsSlot,
  isFireId,
  isTerminalFire,
  LEGACY_PULL_REQUEST_BASE,
  PullRequestHeadMovedError,
  RecordBudgetLedger,
  RepositoryConfigTable,
  type AutomationDecision,
  type AutomationStateStore,
  type FireRecord,
  type FireStore,
  type PullRequestPolicySource,
  type RepositoryConfigLoader,
  type IssueContext,
  type IssueSource,
  type KnowledgePullRequestSource,
  type PullRequestInput,
  type PullRequestLabeler,
  type RiskLabel,
  type RunRecord,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import {
  GitHubApp,
  GitHubBranchProtection,
  GitHubIssueSource,
  GitHubPullRequestSource,
  GitHubRepositoryConfigSource,
  GitHubWorkflowRuns,
} from "@aidd-autopilot/adapter-github";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import {
  DockerPreflightRunner,
  PREPARED_BASE_FILE,
  PREPARED_BUNDLE_FILE,
  PREPARED_INPUT_DIRECTORY,
  StagedDockerRunner,
  countLabeledRunResources,
  readDockerHostResources,
  readRunProgress,
  removeRunContainers,
  resourceRunId,
  type DockerOptions,
  type HostResources,
} from "@aidd-autopilot/platform-docker";
import { controllerArtifactLimits, DEFAULT_CATCH_UP_WINDOW_MINUTES, loadConfig, readGitHubAppPrivateKey, type ControllerConfig, type EgressAllowlist } from "./config.js";
import { withProcessLock, type ProcessLockOptions } from "./process-lock.js";
import { assertDispatchGates, evaluateDispatchGates, firstRefusedGate, localDispatchGates, type DispatchGateInput } from "./dispatch-gates.js";
import { diagnose, doctorExitCode, renderDoctor, type DoctorEnvironment } from "./doctor.js";
import { runInit, type InitPrompt } from "./init.js";
import { isLiveRun, renderStatusReport, stageProgressOf, type StageProgress } from "./status-report.js";
import { assertImagePins, checkImagePins, digestOf } from "./image-pins.js";
import { pruneTerminalRuns } from "./prune.js";
import { buildRunReport, parseReportArguments, renderRunReportMarkdown } from "./run-report.js";
import { buildCostReport, parseCostArguments, renderCostReport } from "./cost-report.js";
import { loadReportRuns } from "./run-report-source.js";
import { workspacePathFor } from "./run-paths.js";
import { HoldingNotifier } from "./holding-notifier.js";
import { ContainerAutomationPreflight } from "./automation-preflight.js";
import { automationFiresDirectory, automationsDirectory, FileAutomationStateStore, FileFireStore } from "./automation-store.js";
import { WebhookNotifier } from "./webhook-notifier.js";
import { assertRunId, isRunLockHeld, reportWorkerHandshake, runLockPath, spawnDetachedWorker, withRunLock, workerLogPath } from "./run-worker.js";
import {
  activeEmergencyStopMessage,
  emergencyStopId,
  emergencyStopMessage,
  isUnfinished,
  readEmergencyStop,
  resumeController,
  stopRuns,
  writeEmergencyStop,
  type EmergencyStopMarker,
} from "./emergency-stop.js";

const EGRESS_POLICY_DIRECTORY = new URL("../../../config/egress/", import.meta.url);
const DEFAULT_EGRESS: EgressAllowlist = {
  deps: readEgressPolicy("deps"),
  agent: readEgressPolicy("agent"),
  publish: readEgressPolicy("publish"),
};

function readEgressPolicy(stage: keyof EgressAllowlist): string[] {
  return readFileSync(new URL(`${stage}.txt`, EGRESS_POLICY_DIRECTORY), "utf8").split(/\s+/).filter((domain) => domain.length > 0);
}

/** Every default domain, for the release gate's view of the policy. Each stage gets only its own. */
export function controllerDefaultEgressDomains(): string[] {
  return [...new Set([...DEFAULT_EGRESS.deps, ...DEFAULT_EGRESS.agent, ...DEFAULT_EGRESS.publish])];
}

export function controllerDefaultEgress(): EgressAllowlist {
  return { deps: [...DEFAULT_EGRESS.deps], agent: [...DEFAULT_EGRESS.agent], publish: [...DEFAULT_EGRESS.publish] };
}

export interface PredictedTerminalResult {
  state: "succeeded" | "needs_info" | "blocked" | "split_proposed" | undefined;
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

export class ShadowIssueSource implements IssueSource, PullRequestLabeler {
  private predicted: PredictedTerminalResult = { state: undefined };

  constructor(private readonly source: Pick<IssueSource, "listQueued" | "listSizeConflicts" | "listResumable" | "questionRoundCount" | "fetchContext">) {}

  listQueued(): Promise<TaskRef[]> { return this.source.listQueued(); }
  listSizeConflicts(): Promise<TaskRef[]> { return this.source.listSizeConflicts(); }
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
  /** The label choice is already in the predicted pull request body; shadow execution writes nothing to GitHub. */
  async applyRiskLabel(_task: TaskRef, _pullRequestUrl: string, _label: RiskLabel): Promise<void> {}
  async markSplitProposed(_task: TaskRef, _comment: string, _idempotencyKey: string): Promise<void> {
    this.predicted = { ...this.predicted, state: "split_proposed" };
  }
  predictedTerminalResult(): PredictedTerminalResult { return structuredClone(this.predicted); }
}

interface ControllerSystem {
  controller: Controller;
  pullRequestPolicy: PullRequestPolicySource;
  /** Loaded once per tick by the dispatch gate; the controller dispatches with the same resolutions. */
  repositoryConfigs: RepositoryConfigLoader;
  stateDirectory: string;
  shadow?: ShadowIssueSource;
  /** Absent when no notification is configured, and always in shadow mode (dry-run notifies no one). */
  notifier?: HoldingNotifier;
  /** Absent in compositions without automations (tests). dry-run evaluates without writing. */
  automation?: {
    scheduler: AutomationScheduler;
    fires: FireStore;
    states: AutomationStateStore;
  };
  /** Asked by `status` for the open aidd:knowledge pull requests. Absent in shadow mode. */
  knowledgePullRequests?: KnowledgePullRequestSource;
}

/**
 * Prepares the fixed copy of the base commit on the host, then hands the request to the staged
 * runtime. The host never runs git inside a tree the agent has written.
 */
export class PreparingRunnerLauncher implements RunnerLauncher {
  constructor(
    private readonly staged: StagedDockerRunner,
    private readonly workspaceManager: GitWorkspaceManager,
  ) {}

  async launch(requestPath: string) {
    let value: unknown;
    try { value = JSON.parse(await readFile(requestPath, "utf8")) as unknown; } catch { throw new Error("Controller request is not readable JSON"); }
    const validated = validateRunRequest(value);
    if (!validated.ok) throw new Error(`Invalid controller request: ${validated.errors.join("; ")}`);
    const request = validated.value;
    if (request.workspace.working_dir !== this.workspaceManager.pathForRun(request.run_id)) {
      throw new Error("Run request does not use its dedicated workspace");
    }
    await this.workspaceManager.prepare({
      repository: request.task.repository,
      runId: request.run_id,
      branch: request.workspace.branch,
      baseBranch: request.workspace.base_branch,
      // A follow-up starts from its pull request's branch, at the head dispatch pinned.
      ...(request.follow_up === undefined ? {} : { pullRequestHead: { branch: request.workspace.branch, sha: request.follow_up.head_sha } }),
    });
    return this.staged.launch(requestPath);
  }

  collect(run: { run_id: string }): Promise<unknown> {
    return this.staged.collect(run);
  }

  cleanup(run: { run_id: string }): Promise<void> {
    return this.staged.cleanup(run);
  }
}

export interface PreparedRun {
  directory: string;
  baseSha: string;
}

export class GitWorkspaceManager {
  constructor(
    private readonly sourceWorkspaces: Readonly<Record<string, string>>,
    private readonly root: string,
  ) {}

  pathForRun(runId: string): string {
    return workspacePathFor(this.root, runId);
  }

  /**
   * Fetches the run's base branch (the repository's default branch for requests written before
   * base_branch existed) from origin into a throwaway bare repository, then
   * writes that base commit as one bundle under the run's directory. Only the bundle and a record
   * with its digest leave this function. The source tree is read, never checked out or written.
   */
  async prepare(input: {
    repository: string;
    runId: string;
    branch: string;
    baseBranch?: string | undefined;
    /** A follow-up's start: the pull request branch, which must still be at this commit. */
    pullRequestHead?: { branch: string; sha: string };
  }): Promise<PreparedRun> {
    const source = this.sourceWorkspaces[input.repository];
    if (source === undefined) throw new Error(`No workspace mapping for repository ${input.repository}`);
    await verifyWorkspaceRepository(source, input.repository);
    const target = this.pathForRun(input.runId);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
    return prepareBaseBundle({
      repositoryDirectory: source,
      remote: "origin",
      repository: input.repository,
      target,
      baseBranch: input.pullRequestHead?.branch ?? input.baseBranch,
      ...(input.pullRequestHead === undefined ? {} : { expectedSha: input.pullRequestHead.sha }),
    });
  }
}

/**
 * Fetches a remote's base branch (its default branch when none is given) into a throwaway bare repository and writes that base commit
 * as one bundle, plus a record with its digest, under `target`. The repository directory is only
 * read. Nothing in the source tree is checked out or written.
 */
export async function prepareBaseBundle(input: {
  repositoryDirectory: string;
  remote: string;
  repository: string;
  target: string;
  baseBranch?: string | undefined;
  /** When set, the fetched branch must be at this commit, or nothing is prepared (PullRequestHeadMovedError). */
  expectedSha?: string;
}): Promise<PreparedRun> {
  const { repositoryDirectory: source, remote, target } = input;
  await rm(target, { recursive: true, force: true });
  await mkdir(join(target, PREPARED_INPUT_DIRECTORY), { recursive: true, mode: 0o700 });
  try {
    const baseBranch = input.baseBranch ?? await defaultBranchOf(source, remote);
    await executeFile("git", ["-C", source, "fetch", "--quiet", "--no-tags", remote, `refs/heads/${baseBranch}`]);
    const baseSha = (await executeFile("git", ["-C", source, "rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)) throw new Error("Base branch did not resolve to a commit");
    if (input.expectedSha !== undefined && baseSha !== input.expectedSha) {
      throw new PullRequestHeadMovedError("The pull request branch moved after the follow-up was dispatched");
    }

    const baseRepository = join(target, "base.git");
    await executeFile("git", ["init", "--quiet", "--bare", "--template=", baseRepository]);
    await executeFile("git", [
      "-C", baseRepository,
      "-c", "uploadpack.allowAnySHA1InWant=true",
      "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source, `${baseSha}:refs/heads/aidd-base`,
    ]);
    const bundlePath = join(target, PREPARED_INPUT_DIRECTORY, PREPARED_BUNDLE_FILE);
    await executeFile("git", ["-C", baseRepository, "bundle", "create", bundlePath, "refs/heads/aidd-base"]);
    await rm(baseRepository, { recursive: true, force: true });
    await chmod(bundlePath, 0o400);

    const bundleSha256 = createHash("sha256").update(await readFile(bundlePath)).digest("hex");
    await writeFile(join(target, PREPARED_BASE_FILE), `${JSON.stringify({
      schema_version: 1,
      repository: input.repository,
      base_sha: baseSha,
      bundle_sha256: bundleSha256,
    })}\n`, { flag: "wx", mode: 0o600 });
    return { directory: target, baseSha };
  } catch (error: unknown) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

/** Follow-up ledgers of one mode: one file per autopilot pull request. */
export function ledgerDirectory(dataDirectory: string, mode: "production" | "shadow"): string {
  return join(dataDirectory, mode, "pull-requests");
}

export function composeController(config: ControllerConfig, shadowMode = false): ControllerSystem {
  // One App: the controller's own token stays in this process; the runner gets a per-run token minted right before publish.
  const githubApp = new GitHubApp({
    appId: config.githubApp.appId,
    privateKey: () => readGitHubAppPrivateKey(config.githubApp.privateKeyPath),
    installations: config.githubApp.installations,
    repositories: config.repositories,
  });
  const controllerToken = (owner: string) => githubApp.controllerToken(owner);
  const productionIssue = new GitHubIssueSource({ repositories: config.repositories, token: controllerToken, automationAuthor: () => githubApp.botLogin() });
  const branchProtection = new GitHubBranchProtection({ token: controllerToken });
  const shadow = shadowMode ? new ShadowIssueSource(productionIssue) : undefined;
  const issue = shadow ?? productionIssue;
  const modeDirectory = shadowMode ? "shadow" : "production";
  const stateDirectory = join(config.dataDirectory, modeDirectory, "runs");
  const artifactRoot = join(config.dataDirectory, modeDirectory, "artifacts");
  const workspaceManager = new GitWorkspaceManager(
    config.repositoryWorkspaces,
    join(config.dataDirectory, modeDirectory, "workspaces"),
  );
  const artifacts = new FileRunArtifacts(artifactRoot, controllerArtifactLimits(config));
  // The staged runtime always enforces the stage allowlists. Open egress is not a mode it has.
  const staged = new StagedDockerRunner({
    emergencyStopRequested: async () => await activeEmergencyStopMessage(config.dataDirectory) !== undefined,
    image: config.runnerImage,
    proxyImage: config.proxyImage,
    runtime: config.containerRuntime,
    runtimeArgv0: config.containerRuntimeArgv0,
    artifactRoot,
    egress: {
      deps: [...DEFAULT_EGRESS.deps, ...config.egressAllowlist.deps],
      agent: [...DEFAULT_EGRESS.agent, ...config.egressAllowlist.agent],
      publish: [...DEFAULT_EGRESS.publish, ...config.egressAllowlist.publish],
    },
    limits: {
      cpus: config.containerCpus,
      memory: config.containerMemory,
      pidsLimit: config.containerPidsLimit,
      workspaceSize: config.workspaceSize,
      tmpSize: config.tmpSize,
      outputSize: config.outputSize,
      maxArtifactBytes: config.maxArtifactBytes,
      maxBundleBytes: config.maxBundleBytes,
      maxArtifactFiles: config.maxArtifactFiles,
      ingestTimeoutSeconds: config.ingestTimeoutSeconds,
    },
    modelToken: config.runnerModelToken,
    modelEnvironmentName: config.runnerModelAuthMode === "oauth" ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY",
    runnerGitHubCredential: (repository) => githubApp.mintRunnerCredential(repository),
    revokeRunnerGitHubCredential: (credential) => githubApp.revokeInstallationToken(credential.token),
    shadowMode,
  });
  const runner = new PreparingRunnerLauncher(staged, workspaceManager);
  const followUpPolicy = config.followUp ?? defaultFollowUpPolicy(config.limits.max_usd);
  const repositoryConfigs = new RepositoryConfigTable(
    new GitHubRepositoryConfigSource({ token: controllerToken }),
    config.repositories,
    config.limits,
    config.maxConcurrentRuns,
    followUpPolicy,
    config.budgets,
    {
      max_fires_per_hour: config.automationMaxFiresPerHour ?? DEFAULT_HOST_AUTOMATION_LIMITS.max_fires_per_hour,
      max_concurrent: config.automationMaxConcurrent ?? DEFAULT_HOST_AUTOMATION_LIMITS.max_concurrent,
    },
  );
  // A shadow run opens no pull request, so it has none to follow up.
  const workflowRuns = new GitHubWorkflowRuns({ token: controllerToken });
  const followUps = shadowMode ? undefined : {
    ledger: new FileFollowUpLedgerStore(ledgerDirectory(config.dataDirectory, modeDirectory)),
    pullRequests: new GitHubPullRequestSource({ repositories: config.repositories, token: controllerToken }),
    policy: followUpPolicy,
    // GitHub Actions only, with the controller's actions:read permission.
    ci: workflowRuns,
  };
  const notifier = shadowMode || config.notifications === undefined
    ? undefined
    : new HoldingNotifier(new WebhookNotifier({
      urlFile: config.notifications.webhookUrlFile,
      ...(config.notifications.events === undefined ? {} : { events: config.notifications.events }),
      dataDirectory: config.dataDirectory,
    }));
  const controller = new Controller({
    emergencyStop: () => activeEmergencyStopMessage(config.dataDirectory),
    ...(notifier === undefined ? {} : { notifier }),
    // A shadow run never publishes, so it never proposes knowledge either.
    ...(shadowMode ? {} : { knowledge: { enabled: config.knowledgeProposals === true, pullRequests: productionIssue } }),
    issue,
    // The same adapter (or its shadow stand-in, which writes nothing): labels go through the controller token only.
    pullRequestLabeler: shadow ?? productionIssue,
    runner,
    store: new FileRunStore(stateDirectory),
    artifacts,
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: digestOf(config.runnerImage),
    proxyImageDigest: digestOf(config.proxyImage),
    adapterVersions: { issue: "github-0.1.0", runner: shadowMode ? "shadow-staged-0.1.0" : "docker-staged-0.1.0" },
    limits: config.limits,
    workspace: (task, runId) => ({
      working_dir: workspaceManager.pathForRun(runId),
      branch: `aidd/${task.repository.replaceAll("/", "-")}-issue-${task.issue_number}-${runId}`,
      artifact_dir: join(artifactRoot, runId),
    }),
    modelDataPolicy: (repository) => config.repositoryModelDataPolicies[repository],
    splitMessages: aiddSplitMessages,
    repositoryConfig: (repository) => repositoryConfigs.get(repository),
    ...(followUps === undefined ? {} : { followUps }),
    ...(config.budgets === undefined ? {} : { budgets: config.budgets }),
    createRunId: randomUUID,
  });
  // dry-run reads the production automation state to show what the next tick would do; it never writes it.
  const automationPath = join(config.dataDirectory, "production");
  const fires = new FileFireStore(automationFiresDirectory(automationPath));
  const states = new FileAutomationStateStore(automationsDirectory(automationPath));
  // The preflight gets the stage limits and nothing else: no network, no proxy, no credential.
  const preflight = new ContainerAutomationPreflight({
    runner: new DockerPreflightRunner({
      image: config.runnerImage,
      runtime: config.containerRuntime,
      runtimeArgv0: config.containerRuntimeArgv0,
      limits: { cpus: config.containerCpus, memory: config.containerMemory, pidsLimit: config.containerPidsLimit, workspaceSize: config.workspaceSize, tmpSize: config.tmpSize },
    }),
    prepareBase: ({ repository, fireId, baseBranch }) => workspaceManager.prepare({ repository, runId: fireId, branch: fireId, baseBranch }),
    workspacePath: (fireId) => workspaceManager.pathForRun(fireId),
    artifactRoot,
  });
  const scheduler = new AutomationScheduler({
    states,
    fires,
    issues: productionIssue,
    workflowRuns,
    preflight,
    repositories: config.repositories,
    repositoryConfig: (repository) => repositoryConfigs.get(repository),
    automationCapConfigured: hasAutomationCap(config.budgets),
    catchUpWindowMinutes: config.catchUpWindowMinutes ?? DEFAULT_CATCH_UP_WINDOW_MINUTES,
    emergencyStop: () => activeEmergencyStopMessage(config.dataDirectory),
    ...(notifier === undefined ? {} : { notifier }),
  });
  return {
    controller,
    pullRequestPolicy: branchProtection,
    repositoryConfigs,
    stateDirectory,
    ...(shadow === undefined ? {} : { shadow }),
    ...(notifier === undefined ? {} : { notifier }),
    automation: { scheduler, fires, states },
    ...(shadowMode ? {} : { knowledgePullRequests: productionIssue }),
  };
}

export interface CliDependencies {
  configPath?: string;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  load?: (path: string) => Promise<ControllerConfig>;
  compose?: (config: ControllerConfig, shadowMode: boolean) => ControllerSystem;
  now?: () => Date;
  /** Counts labeled Docker resources for resume. Defaults to the configured runtime. */
  countLabeledResources?: () => Promise<number>;
  /** How long stop and resume wait for a held tick lock before failing. */
  lockWaitMs?: number;
  lockPollMs?: number;
  /** Dispatch-time image check. Defaults to the local Docker inspection of both pinned images. */
  verifyImages?: (config: ControllerConfig) => Promise<void>;
  /**
   * Test seams for stop: onWaitIteration runs at each pass made without the tick lock, before the marker re-write;
   * afterPass runs after every pass, with or without the tick lock, before stop decides whether to wait again.
   */
  stopHooks?: { onWaitIteration?: () => Promise<void>; afterPass?: () => Promise<void> };
  /**
   * How tick hands a run to its worker. "detached" (the tick default) spawns a `run-worker` process and
   * returns once it holds the run lock. "inline" (the dry-run default) runs the worker to the end in this
   * process, under the same run lock. A function replaces both, for tests.
   */
  workers?: "detached" | "inline" | ((runId: string) => Promise<void>);
  /** The Docker host's CPUs and memory for the dispatch capacity check. Defaults to `docker info`. */
  hostResources?: (config: ControllerConfig) => Promise<HostResources>;
  /** Test seams for doctor's host checks. The dispatch gates always come from the same walk tick runs. */
  doctor?: Partial<Pick<DoctorEnvironment, "platform" | "homeDirectory" | "xdgConfigHome" | "nodeVersion" | "probe" | "readText" | "mintToken">>;
  /** Test seams for init. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  initPrompt?: InitPrompt;
  findExecutable?: (command: string) => Promise<string | undefined>;
}

/** The bundled entry point. A spawned worker runs the same file the tick runs. */
const CONTROLLER_ENTRYPOINT = fileURLToPath(import.meta.url);

const DEFAULT_LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 250;

export async function runCli(arguments_: string[], dependencies: CliDependencies = {}): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const command = arguments_[0];
  if (command === "init") {
    return runInit(arguments_.slice(1), {
      stdin: dependencies.stdin ?? process.stdin,
      stdout,
      stderr,
      defaultConfigPath: configPathOf(dependencies),
      findExecutable: dependencies.findExecutable ?? findExecutable,
      now: dependencies.now ?? (() => new Date()),
      ...(dependencies.initPrompt === undefined ? {} : { prompt: dependencies.initPrompt }),
    });
  }
  if (command === "doctor") return runDoctor(arguments_.slice(1), dependencies, stdout, stderr);
  if (!COMMANDS.includes(command as (typeof COMMANDS)[number])) return usage(stderr);
  const reason = command === "stop" ? parseReason(arguments_.slice(1)) : undefined;
  if (command === "stop" && reason === undefined) return usage(stderr);
  const statusOptions = command === "status" ? parseStatus(arguments_.slice(1)) : undefined;
  if (command === "status" && statusOptions === undefined) return usage(stderr);
  const prune = command === "prune" ? parsePrune(arguments_.slice(1)) : undefined;
  if (command === "prune" && prune === undefined) return usage(stderr);
  const report = command === "report" ? parseReportArguments(arguments_.slice(1), (dependencies.now ?? (() => new Date()))()) : undefined;
  if (command === "report" && report === undefined) return usage(stderr);
  const cost = command === "cost" ? parseCostArguments(arguments_.slice(1), (dependencies.now ?? (() => new Date()))()) : undefined;
  if (command === "cost" && cost === undefined) return usage(stderr);
  const workerRunId = command === "run-worker" ? parseRunId(arguments_.slice(1)) : undefined;
  if (command === "run-worker" && workerRunId === undefined) return usage(stderr);
  const waitOptions = { timeoutMs: dependencies.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, pollMs: dependencies.lockPollMs ?? LOCK_POLL_MS };
  try {
    const path = configPathOf(dependencies);
    const config = await (dependencies.load ?? loadConfig)(path);
    await ensureControllerDataDirectory(config.dataDirectory);
    const system = (dependencies.compose ?? composeController)(config, command === "dry-run");
    if (command === "run-worker") {
      // The tick that spawned this worker waits for the handshake, so it is sent before the run is advanced.
      const owned = await withRunLock(runLockPath(system.stateDirectory, workerRunId!), async () => {
        await reportWorkerHandshake("ready");
        await advanceOwned(system, workerRunId!);
      });
      if (!owned.acquired) await reportWorkerHandshake("busy");
      return 0;
    }
    if (command === "status") {
      const stop = await readEmergencyStop(config.dataDirectory);
      const scan = await readStatuses(system.stateDirectory);
      const now = dependencies.now ?? (() => new Date());
      const progress = await readLiveProgress(scan.records, join(config.dataDirectory, "production", "workspaces"));
      if (statusOptions!.json) {
        if (stop !== undefined) stderr.write(`Emergency stop active since ${stop.stopped_at}: ${stop.reason}\n`);
        const at = now();
        stdout.write(`${JSON.stringify(scan.records.map((record) => {
          const stage = stageProgressOf(record, progress, at);
          return stage === undefined ? record : { ...record, progress: stage };
        }))}\n`);
      } else {
        const gate = await firstRefusedGate(localDispatchGates({
          config,
          verifyImages: dependencies.verifyImages ?? defaultVerifyImages,
          hostResources: dependencies.hostResources ?? defaultHostResources,
        }));
        const automations = system.automation === undefined
          ? undefined
          : { states: await system.automation.states.list(), fires: await system.automation.fires.list() };
        const haltedPullRequests = (await new FileFollowUpLedgerStore(ledgerDirectory(config.dataDirectory, "production")).list())
          .filter((ledger) => ledger.halted !== undefined && ledger.closed === undefined)
          .map((ledger) => ({ repository: ledger.repository, number: ledger.number, reason: ledger.halted!.reason }));
        stdout.write(renderStatusReport({
          records: scan.records, now: now(), emergencyStop: stop, gate, haltedPullRequests, budgets: budgetUsages(config, scan.records, now()), progress,
          ...(config.knowledgeProposals === true && system.knowledgePullRequests !== undefined
            ? { knowledgePullRequests: await openKnowledgePullRequests(system.knowledgePullRequests, config.repositories) }
            : {}),
          ...(automations === undefined ? {} : { automations }),
        }));
      }
      for (const failure of scan.unreadable) stderr.write(`${describeRunFailure(failure)}\n`);
    } else if (command === "stop") {
      const outcome = await runEmergencyStop({
        system,
        dataDirectory: config.dataDirectory,
        reason: reason!,
        now: dependencies.now ?? (() => new Date()),
        wait: waitOptions,
        docker: { runtime: config.containerRuntime, runtimeArgv0: config.containerRuntimeArgv0 },
        hooks: dependencies.stopHooks ?? {},
      });
      for (const failure of outcome.unreadable) stderr.write(`${describeRunFailure(failure)}\n`);
      stdout.write(`${JSON.stringify({
        emergency_stop: outcome.marker,
        marker_read_under_lock: outcome.markerReadUnderLock,
        marker_write_error: outcome.markerWriteError ?? null,
        runs: outcome.runs,
        failed_runs: outcome.failures.map((failure) => failure.run_id),
        pending_runs: outcome.pending,
        container_removal_errors: outcome.removal_errors,
      })}\n`);
      if (outcome.markerWriteError !== undefined) stderr.write(`${outcome.markerWriteError}\n`);
      for (const failure of outcome.failures) stderr.write(`run ${failure.run_id}: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}\n`);
      if (outcome.pending.length > 0) {
        stderr.write(`Emergency stop is in force, but runs are still pending: ${outcome.pending.join(", ")}. Their containers were removed; the worker that owns each run will block it, or re-run stop after the worker exits.\n`);
      }
      if (outcome.markerWriteError !== undefined || outcome.failures.length > 0 || outcome.pending.length > 0) return 1;
    } else if (command === "resume") {
      const countLabeled = dependencies.countLabeledResources ?? (() => countLabeledRunResources({ runtime: config.containerRuntime, runtimeArgv0: config.containerRuntimeArgv0 }));
      const { resumedStop, unreadable } = await withTickLockWithin(config.dataDirectory, "resume", waitOptions, async () => {
        const scan = await readStatuses(system.stateDirectory);
        return {
          resumedStop: await resumeController({
            dataDirectory: config.dataDirectory,
            records: scan.records,
            unfinishedFires: (await unfinishedFires(system)).map((fire) => fire.fire_id),
            countLabeledResources: countLabeled,
          }),
          unreadable: scan.unreadable,
        };
      });
      if (resumedStop !== undefined) {
        await system.notifier?.notify({ type: "emergency_resume", id: `emergency_resume:${resumedStop}`, occurred_at: (dependencies.now ?? (() => new Date()))().toISOString() });
      }
      stdout.write(`${JSON.stringify({ resumed: resumedStop !== undefined })}\n`);
      for (const failure of unreadable) stderr.write(`${describeRunFailure(failure)}\n`);
    } else if (command === "prune") {
      const result = await withTickLockWithin(config.dataDirectory, "prune", waitOptions, () => pruneTerminalRuns({
        dataDirectory: config.dataDirectory,
        olderThanDays: prune!.olderThanDays,
        now: (dependencies.now ?? (() => new Date()))(),
        dryRun: prune!.dryRun,
      }));
      stdout.write(`${JSON.stringify(result)}\n`);
    } else if (command === "report") {
      // Read-only: unreadable records are reported, never quarantined, and no lock is taken.
      const scan = await readStatuses(system.stateDirectory, { quarantine: false });
      const runs = await loadReportRuns({ records: scan.records, artifactRoot: join(config.dataDirectory, "production", "artifacts"), limits: controllerArtifactLimits(config), since: report!.since, until: report!.until });
      const built = buildRunReport({ runs, since: report!.since, until: report!.until });
      stdout.write(report!.format === "json" ? `${JSON.stringify(built)}\n` : renderRunReportMarkdown(built));
      for (const failure of scan.unreadable) stderr.write(`${describeRunFailure(failure)}\n`);
    } else if (command === "cost") {
      // Read-only, like report: no lock, no quarantine.
      const scan = await readStatuses(system.stateDirectory, { quarantine: false });
      const built = buildCostReport(scan.records, cost!);
      stdout.write(cost!.json ? `${JSON.stringify(built)}\n` : renderCostReport(built));
      for (const failure of scan.unreadable) stderr.write(`${describeRunFailure(failure)}\n`);
    } else if (command === "verify-images") {
      const checks = await checkImagePins(config.containerRuntime, pinnedImages(config), config.containerRuntimeArgv0);
      stdout.write(`${JSON.stringify(checks)}\n`);
      for (const check of checks.filter((candidate) => !candidate.ok)) stderr.write(`${check.role} image ${check.ref}: ${check.problem}\n`);
      if (checks.some((check) => !check.ok)) return 1;
    } else {
      const runFailures: string[] = [];
      const automationDecisions: AutomationDecision[] = [];
      const workers = dependencies.workers ?? (command === "dry-run" ? "inline" : "detached");
      const startWorker = typeof workers === "function"
        ? workers
        : workers === "inline"
          ? (runId: string) => runInlineWorker(system, runId)
          : (runId: string) => spawnWorker(system, resolve(path), runId);
      try {
        // dry-run is the same tick against shadow adapters: same lock, same gates, same recovery order.
        await withTickLock(config.dataDirectory, () => gatedTick(system, config, {
          runFailures,
          verifyImages: dependencies.verifyImages ?? defaultVerifyImages,
          hostResources: dependencies.hostResources ?? defaultHostResources,
          startWorker,
          automationDecisions,
        }));
      } catch (error: unknown) {
        if (system.shadow !== undefined) await persistShadowPrediction(system);
        throw error;
      }
      if (system.shadow !== undefined) {
        // What the next tick would do with each automation. Nothing was written, run, or opened.
        if (automationDecisions.length > 0) stdout.write(`${JSON.stringify({ automations: automationDecisions })}\n`);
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

function configPathOf(dependencies: Pick<CliDependencies, "configPath">): string {
  return dependencies.configPath ?? process.env.AIDD_AUTOPILOT_CONFIG ?? join(homedir(), ".aidd-autopilot", "config.json");
}

/**
 * Checks every prerequisite and production dispatch gate and prints OK / NG / SKIP / WARN with a fix.
 * The gates are the walk tick runs (`evaluateDispatchGates` over `dispatchGateInput`), against the
 * production composition. Besides creating a missing data directory owner-only, as every command does, doctor
 * only reads: run records are scanned without quarantine and no lock is taken.
 */
async function runDoctor(arguments_: string[], dependencies: CliDependencies, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream): Promise<number> {
  if (arguments_.length > 1 || (arguments_.length === 1 && arguments_[0] !== "--offline")) {
    stderr.write("Usage: aidd-autopilot doctor [--offline]\n");
    return 2;
  }
  const secrets: string[] = [];
  const items = await diagnose({
    offline: arguments_[0] === "--offline",
    platform: process.platform,
    homeDirectory: homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
    nodeVersion: process.version,
    probe: probeTool,
    readText: readTextIfPresent,
    mintToken: mintAndRevokeControllerToken,
    ...dependencies.doctor,
    loadConfig: async () => {
      const config = await (dependencies.load ?? loadConfig)(configPathOf(dependencies));
      secrets.push(config.runnerModelToken);
      return config;
    },
    ensureDataDirectory: ensureControllerDataDirectory,
    dispatchGates: (config, offline) => {
      const system = (dependencies.compose ?? composeController)(config, false);
      const records = async () => (await readStatuses(system.stateDirectory, { quarantine: false })).records;
      const checks = { verifyImages: dependencies.verifyImages ?? defaultVerifyImages, hostResources: dependencies.hostResources ?? defaultHostResources };
      return evaluateDispatchGates(dispatchGateInput(system, config, checks, records), { offline });
    },
  });
  stdout.write(renderDoctor(items, secrets));
  return doctorExitCode(items);
}

/** Mints one controller token for the owner to prove the App, key, and installation work, then revokes it. */
async function mintAndRevokeControllerToken(config: ControllerConfig, owner: string): Promise<string> {
  const app = new GitHubApp({
    appId: config.githubApp.appId,
    privateKey: () => readGitHubAppPrivateKey(config.githubApp.privateKeyPath),
    installations: config.githubApp.installations,
    repositories: config.repositories,
  });
  const token = await app.controllerToken(owner);
  try {
    await app.revokeInstallationToken(token);
    return "an installation token was minted and revoked";
  } catch (error: unknown) {
    return `an installation token was minted; revoking it failed (it expires within an hour): ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function readTextIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function probeTool(command: string, arguments_: readonly string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(command, [...arguments_], { timeout: 15_000 }, (error, stdout) => {
      if (error === null) resolveOutput(stdout);
      else reject(error);
    });
  });
}

async function findExecutable(command: string): Promise<string | undefined> {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (!directory.startsWith("/")) continue;
    const candidate = join(directory, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

export interface EmergencyStopRun {
  run_id: string;
  state: string;
  branch: string;
  /** Set when the run could propose knowledge: that branch may have been pushed before the stop too (Issue #30). */
  knowledge_branch?: string;
  pull_request_url?: string;
}

export interface EmergencyStopOutcome {
  /** The marker in force, read under the tick lock when the lock was obtained. */
  marker: EmergencyStopMarker;
  markerReadUnderLock: boolean;
  /** Set when the marker could not be written. The stop still removes containers and finalizes runs. */
  markerWriteError?: string;
  /** Runs that were unfinished when stop started, with their state after this stop's attempts. */
  runs: EmergencyStopRun[];
  failures: RunFailure[];
  /** Runs still unfinished when stop returned. Non-empty when a worker kept its run for the whole wait, or a stop attempt failed. */
  pending: string[];
  /** Container removals that failed for runs a worker owns. Each is retried on the next pass. */
  removal_errors: string[];
  unreadable: RunFailure[];
}

/**
 * Stops every unfinished run. The marker goes first, so no new dispatch starts. Neither the tick lock nor a
 * run lock is waited for. Each pass looks at every unfinished run: a run whose run lock stop can take is
 * finalized by stop itself (its containers are removed before the block is sent). A run that a live worker
 * owns has its labeled containers removed (idempotent, no lock), and that worker finalizes it as blocked
 * when its collect fails. Passes repeat only while some worker still owns a run, until the wait ends; stop
 * then reports the runs still pending. The tick lock is taken when free, only so a corrupt record can be
 * moved aside and the marker reported is the one read under it.
 *
 * The stop writes its own marker (its id is fixed for the whole stop) on every pass, so a resume that
 * removed it is undone by the next pass. A marker that cannot be written does not stop the stop: the
 * runs are still removed and finalized (core treats an unreadable marker as stopped), and the failure is reported.
 */
async function runEmergencyStop(input: {
  system: ControllerSystem;
  dataDirectory: string;
  reason: string;
  now: () => Date;
  wait: { timeoutMs: number; pollMs: number };
  docker: DockerOptions;
  hooks?: { onWaitIteration?: () => Promise<void>; afterPass?: () => Promise<void> };
}): Promise<EmergencyStopOutcome> {
  const { system, dataDirectory, reason, wait } = input;
  let marker: EmergencyStopMarker = { id: randomUUID(), reason, stopped_at: input.now().toISOString() };
  let markerWriteError: string | undefined;
  const assertMarker = async (): Promise<void> => {
    try {
      marker = await writeEmergencyStop(dataDirectory, marker.reason, new Date(marker.stopped_at), marker.id);
      markerWriteError = undefined;
    } catch (error: unknown) {
      markerWriteError = `emergency stop marker could not be written: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  let markerReadUnderLock = false;
  let failures: RunFailure[] = [];
  let unreadable: RunFailure[] = [];
  let ownedByWorkers: string[] = [];
  const removalErrors: string[] = [];
  const stopPass = async (records: RunRecord[]): Promise<void> => {
    const owned: string[] = [];
    // A run is finalized here only under its run lock. Without it, a worker is advancing the run.
    const claiming = {
      stopRun: async (runId: string, message: string): Promise<void> => {
        const claimed = await withRunLock(runLockPath(system.stateDirectory, runId), () => system.controller.stopRun(runId, message));
        if (!claimed.acquired) owned.push(runId);
      },
    };
    failures = await stopRuns(claiming, records, emergencyStopMessage(marker));
    for (const record of records.filter((candidate) => owned.includes(candidate.run_id))) {
      for (const executionId of executionIdsOf(record)) {
        await removeRunContainers(resourceRunId(executionId), input.docker).catch((error: unknown) => {
          removalErrors.push(`run ${executionId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    // Automation fires end the same way: under their run lock here, else their worker sees its preflight fail and the stop.
    for (const fire of await unfinishedFires(system)) {
      try {
        const claimed = await withRunLock(runLockPath(system.stateDirectory, fire.fire_id), () => system.automation!.scheduler.stop(fire.fire_id, emergencyStopMessage(marker)));
        if (claimed.acquired) continue;
        owned.push(fire.fire_id);
        await removeRunContainers(resourceRunId(fire.fire_id), input.docker).catch((error: unknown) => {
          removalErrors.push(`fire ${fire.fire_id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      } catch (error: unknown) {
        failures.push({ run_id: fire.fire_id, error });
      }
    }
    ownedByWorkers = owned;
  };
  // The blocks this stop delivers are notified only after every pass, so a slow webhook never delays cutting
  // off in-flight work.
  system.notifier?.hold();
  let initiallyUnfinished: string[];
  try {
    await assertMarker();
    // Scans outside the tick lock never quarantine: only a scan under the lock moves a corrupt record.
    initiallyUnfinished = (await readStatuses(system.stateDirectory, { quarantine: false })).records.filter(isUnfinished).map((record) => record.run_id);
    const deadline = Date.now() + wait.timeoutMs;
    for (;;) {
      const underLock = await withTickLock(dataDirectory, async () => {
        await assertMarker();
        markerReadUnderLock = markerWriteError === undefined;
        const scan = await readStatuses(system.stateDirectory);
        unreadable = scan.unreadable;
        await stopPass(scan.records);
      });
      if (!underLock) {
        await input.hooks?.onWaitIteration?.();
        await assertMarker();
        const scan = await readStatuses(system.stateDirectory, { quarantine: false });
        unreadable = scan.unreadable;
        await stopPass(scan.records);
      }
      await input.hooks?.afterPass?.();
      // Waiting helps only while a worker still owns a run. A failed attempt of stop's own is reported now.
      if (ownedByWorkers.length === 0 || Date.now() >= deadline) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, wait.pollMs));
    }
    if (!markerReadUnderLock) {
      // Once more under the lock before returning, so the marker reported is the one in force if the lock is free now.
      await withTickLock(dataDirectory, async () => {
        await assertMarker();
        markerReadUnderLock = markerWriteError === undefined;
      });
    }
  } finally {
    // Also when a pass threw: the blocks already delivered and the stop itself are still notified. Every pass of
    // this stop and a repeated stop keep the marker's id, so the event is sent once. A stop whose marker could not
    // be written is notified too: dispatch may not be blocked, which is what most needs a human.
    await system.notifier?.release([{
      type: "emergency_stop",
      id: `emergency_stop:${emergencyStopId(marker)}`,
      occurred_at: input.now().toISOString(),
      ...(markerWriteError === undefined ? {} : { marker_write_failed: true as const }),
    }]);
  }
  const finalScan = await readStatuses(system.stateDirectory, { quarantine: false });
  const pending = [
    ...finalScan.records.filter(isUnfinished).map((record) => record.run_id),
    ...(await unfinishedFires(system)).map((fire) => fire.fire_id),
  ];
  const runs = finalScan.records
    .filter((record) => initiallyUnfinished.includes(record.run_id))
    .map((record) => ({
      run_id: record.run_id,
      state: record.state,
      branch: record.request?.workspace.branch ?? "",
      ...(record.request?.knowledge?.enabled === true ? { knowledge_branch: knowledgeBranchFor(record.request.workspace.branch) } : {}),
      ...(record.pull_request_url === undefined ? {} : { pull_request_url: record.pull_request_url }),
    }));
  return {
    marker,
    markerReadUnderLock,
    ...(markerWriteError === undefined ? {} : { markerWriteError }),
    runs,
    failures,
    pending,
    removal_errors: removalErrors,
    unreadable,
  };
}

/** Fires still to be finished: not terminal. Stop ends them; resume is refused while any remains. */
async function unfinishedFires(system: Pick<ControllerSystem, "automation">): Promise<FireRecord[]> {
  return (await system.automation?.fires.list() ?? []).filter((fire) => !isTerminalFire(fire.state));
}

/** Every id a run's containers may carry: its original id and each retry's execution id. */
function executionIdsOf(record: RunRecord): string[] {
  return [...new Set([record.run_id, ...(record.execution_ids ?? []), ...(record.request === undefined ? [] : [record.request.run_id])])];
}

interface TickEnvironment {
  runFailures: string[];
  verifyImages: (config: ControllerConfig) => Promise<void>;
  hostResources: (config: ControllerConfig) => Promise<HostResources>;
  startWorker: (runId: string) => Promise<void>;
  /** Filled with what the automation phase decided. dry-run prints it. */
  automationDecisions?: AutomationDecision[];
}

/**
 * One tick under the tick lock. It never waits for a run to finish: every run is advanced by its own worker.
 * Recovery comes before the gates, so a started run whose worker died is picked up (and terminal cleanup
 * proceeds) even while dispatch is refused. A queued run has started nothing, and launching it would start
 * containers, so it is handed to a worker only after every gate passed, in the same phase as new dispatch.
 */
async function gatedTick(system: ControllerSystem, config: ControllerConfig, environment: TickEnvironment): Promise<void> {
  const { runFailures } = environment;
  const beforeGates = await readStatuses(system.stateDirectory);
  runFailures.push(...beforeGates.unreadable.map(describeRunFailure));
  runFailures.push(...(await adoptRuns(system.stateDirectory, beforeGates.records, environment.startWorker, "recovery")).map(describeRunFailure));
  // A fire whose worker died mid-preflight or mid-Issue is recovered like a started run, before the gates.
  // dry-run reads the production fires but never works on them: a fire worker opens a real Issue.
  const dryRun = system.shadow !== undefined;
  const firesBeforeGates = dryRun ? [] : await system.automation?.fires.list() ?? [];
  runFailures.push(...(await adoptFires(system.stateDirectory, firesBeforeGates, environment.startWorker, "recovery")).map(describeRunFailure));
  let beforeDispatch: StatusScan = { records: [], unreadable: [] };
  await assertDispatchGates(dispatchGateInput(system, config, environment, async () => {
    beforeDispatch = await readStatuses(system.stateDirectory);
    return beforeDispatch.records;
  }));
  runFailures.push(...beforeDispatch.unreadable.map(describeRunFailure));
  // A queued run that lost its worker before launch already holds its slot; dispatch counts it as active.
  runFailures.push(...(await adoptRuns(system.stateDirectory, beforeDispatch.records, environment.startWorker, "launch")).map(describeRunFailure));
  const fires = await system.automation?.fires.list() ?? [];
  if (!dryRun) runFailures.push(...(await adoptFires(system.stateDirectory, fires, environment.startWorker, "launch")).map(describeRunFailure));
  const reservedSlots = fires.filter((fire) => !isTerminalFire(fire.state)).map((fire) => fire.repository);
  const owned = await ownedRuns(system.stateDirectory, beforeDispatch.records);
  // People's Issues are dispatched first; automations take only the slots left after them.
  const dispatched = await system.controller.dispatch({ records: beforeDispatch.records, owned, maxConcurrentRuns: config.maxConcurrentRuns, reservedSlots });
  runFailures.push(...(await startWorkers(dispatched, environment.startWorker)).map(describeRunFailure));
  if (system.automation === undefined) return;
  const afterDispatch = await readStatuses(system.stateDirectory);
  const ownedAfter = await ownedRuns(system.stateDirectory, afterDispatch.records);
  const activeByRepository = new Map<string, number>();
  let held = reservedSlots.length;
  for (const repository of reservedSlots) activeByRepository.set(repository, (activeByRepository.get(repository) ?? 0) + 1);
  for (const record of afterDispatch.records) {
    if (!holdsSlot(record, ownedAfter)) continue;
    held += 1;
    const repository = record.request?.task.repository;
    if (repository !== undefined) activeByRepository.set(repository, (activeByRepository.get(repository) ?? 0) + 1);
  }
  const evaluation = await system.automation.scheduler.evaluate({
    ledger: system.controller.budgetLedger(afterDispatch.records),
    records: afterDispatch.records,
    slots: { free: config.maxConcurrentRuns - held, activeByRepository, repositoryBound: (repository) => system.controller.repositoryBound(repository) },
    dryRun,
  });
  environment.automationDecisions?.push(...evaluation.decisions);
  runFailures.push(...evaluation.failures.map((failure) => describeRunFailure({ run_id: failure.id, error: failure.error })));
  runFailures.push(...(await startWorkers(evaluation.fire_ids, environment.startWorker)).map(describeRunFailure));
}

/**
 * Starts a worker for every unfinished fire whose run lock is free. "recovery" takes fires that were in the
 * preflight or opening the Issue; "launch" takes queued fires, which start a container, only after the gates.
 */
async function adoptFires(
  stateDirectory: string,
  fires: readonly FireRecord[],
  startWorker: (runId: string) => Promise<void>,
  phase: "recovery" | "launch",
): Promise<RunFailure[]> {
  const orphaned: string[] = [];
  for (const fire of fires) {
    if (isTerminalFire(fire.state) || (phase === "launch") !== (fire.state === "queued")) continue;
    if (!await isRunLockHeld(runLockPath(stateDirectory, fire.fire_id))) orphaned.push(fire.fire_id);
  }
  return startWorkers(orphaned, startWorker);
}

/** A run still has work for a worker: it is not terminal (retry_wait aside), its runner is not cleaned, or its notice is pending. */
export function runNeedsWorker(record: Pick<RunRecord, "state" | "runner_cleanup_completed" | "pending_notice">): boolean {
  return record.state === "queued"
    || record.state === "starting"
    || record.state === "running"
    || record.state === "collecting"
    || record.runner_cleanup_completed === false
    || record.pending_notice !== undefined;
}

/** A queued run with no pending notice has started nothing. Launching it is a dispatch, so it waits for the gates. */
export function awaitsLaunch(record: Pick<RunRecord, "state" | "pending_notice">): boolean {
  return record.state === "queued" && record.pending_notice === undefined;
}

/**
 * Starts a worker for every run whose run lock is free (its worker died or never started). "recovery" takes
 * the runs that already started or still need cleanup or a notice, and runs before the gates. "launch" takes
 * the queued runs awaiting launch, and runs only after the gates passed.
 */
export async function adoptRuns(
  stateDirectory: string,
  records: ReadonlyArray<Pick<RunRecord, "run_id" | "state" | "runner_cleanup_completed" | "pending_notice">>,
  startWorker: (runId: string) => Promise<void>,
  phase: "recovery" | "launch",
): Promise<RunFailure[]> {
  const orphaned: string[] = [];
  for (const record of records) {
    const selected = phase === "launch" ? awaitsLaunch(record) : runNeedsWorker(record) && !awaitsLaunch(record);
    if (selected && !await isRunLockHeld(runLockPath(stateDirectory, record.run_id))) orphaned.push(record.run_id);
  }
  return startWorkers(orphaned, startWorker);
}

/** Run ids whose run lock a live worker holds now. Terminal runs are not probed: no worker keeps one. */
async function ownedRuns(stateDirectory: string, records: readonly RunRecord[]): Promise<Set<string>> {
  const owned = new Set<string>();
  for (const record of records) {
    if (!isUnfinished(record)) continue;
    if (await isRunLockHeld(runLockPath(stateDirectory, record.run_id))) owned.add(record.run_id);
  }
  return owned;
}

/** Hands each run to its worker. One run's failure is returned, never allowed to stop the others. */
async function startWorkers(runIds: readonly string[], startWorker: (runId: string) => Promise<void>): Promise<RunFailure[]> {
  const failures: RunFailure[] = [];
  for (const runId of runIds) {
    try {
      await startWorker(runId);
    } catch (error: unknown) {
      failures.push({ run_id: runId, error });
    }
  }
  return failures;
}

/** The dry-run and test worker: the run is advanced in this process, under the same run lock a worker takes. */
async function runInlineWorker(system: ControllerSystem, runId: string): Promise<void> {
  await withRunLock(runLockPath(system.stateDirectory, runId), () => advanceOwned(system, runId));
}

/** A worker advances a run, or an automation fire when the id is a fire's. Both use the same run lock directory. */
async function advanceOwned(system: Pick<ControllerSystem, "controller" | "automation">, id: string): Promise<void> {
  if (!isFireId(id)) {
    await system.controller.advance(id);
    return;
  }
  if (system.automation === undefined) throw new Error(`No automation scheduler for fire ${id}`);
  await system.automation.scheduler.advance(id);
}

/** Spawns a detached `run-worker` that loads the same config file. A worker that reports busy already has an owner. */
async function spawnWorker(system: ControllerSystem, configPath: string, runId: string): Promise<void> {
  try {
    await spawnDetachedWorker({
      argv: [process.execPath, CONTROLLER_ENTRYPOINT, "run-worker", runId],
      logPath: workerLogPath(system.stateDirectory, runId),
      environment: { ...process.env, AIDD_AUTOPILOT_CONFIG: configPath },
    });
  } catch (error: unknown) {
    throw new Error(`worker did not start (log: ${workerLogPath(system.stateDirectory, runId)}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** The inputs of the production dispatch gates. `tick`, `dry-run`, and `doctor` all build them here. */
function dispatchGateInput(
  system: Pick<ControllerSystem, "repositoryConfigs" | "pullRequestPolicy">,
  config: ControllerConfig,
  checks: Pick<DispatchGateInput, "verifyImages" | "hostResources">,
  readRecords: () => Promise<readonly RunRecord[]>,
): DispatchGateInput {
  return {
    config,
    verifyImages: checks.verifyImages,
    hostResources: checks.hostResources,
    verifyWorkspace: verifyWorkspaceRepository,
    repositoryConfigs: system.repositoryConfigs,
    pullRequestPolicy: system.pullRequestPolicy,
    readRecords,
  };
}

function describeRunFailure({ run_id, error }: RunFailure): string {
  return `run ${run_id}: ${error instanceof Error ? error.message : String(error)}`;
}

async function persistShadowPrediction(system: ControllerSystem): Promise<ShadowProjection | undefined> {
  if (system.shadow === undefined) return undefined;
  const latest = (await readStatuses(system.stateDirectory)).records.at(-1);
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
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed" || state === "split_proposed"
    ? state
    : undefined;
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

function githubRepositoryFromRemote(remote: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(remote);
  return match?.[1];
}

async function defaultBranchOf(source: string, remote: string): Promise<string> {
  const output = await executeFile("git", ["-C", source, "ls-remote", "--symref", remote, "HEAD"]);
  const match = /^ref: refs\/heads\/([^\s]+)\tHEAD$/m.exec(output);
  if (match?.[1] === undefined) throw new Error("Origin does not advertise a default branch");
  return match[1];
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

/**
 * Runs action under the tick lock for a command that must not interleave with a tick (stop, resume).
 * A held lock is polled until timeoutMs, then the command fails with a message that names it.
 */
export async function withTickLockWithin<T>(
  directory: string,
  command: string,
  options: { timeoutMs: number; pollMs: number },
  action: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const outcome: { done: boolean; value?: T } = { done: false };
    const acquired = await withTickLock(directory, async () => {
      outcome.value = await action();
      outcome.done = true;
    });
    if (acquired && outcome.done) return outcome.value as T;
    if (Date.now() >= deadline) {
      throw new Error(`controller ${command} gave up after ${options.timeoutMs} ms: a tick holds the tick lock. `
        + (command === "stop"
          ? "The emergency stop marker is already in force, so no new dispatch starts; re-run stop after the tick finishes to end the runs."
          : "Nothing was resumed; re-run resume after the tick finishes."));
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, options.pollMs));
  }
}

function pinnedImages(config: ControllerConfig): Array<{ role: "runner" | "proxy"; ref: string }> {
  return [{ role: "runner", ref: config.runnerImage }, { role: "proxy", ref: config.proxyImage }];
}

function defaultVerifyImages(config: ControllerConfig): Promise<void> {
  return assertImagePins(config.containerRuntime, pinnedImages(config), config.containerRuntimeArgv0);
}

function defaultHostResources(config: ControllerConfig): Promise<HostResources> {
  return readDockerHostResources({ runtime: config.containerRuntime, runtimeArgv0: config.containerRuntimeArgv0 });
}

export interface StatusScan {
  records: RunRecord[];
  /** Records that could not be read or validated. Each one was moved aside and is never reconciled or published. */
  unreadable: RunFailure[];
}

/**
 * Reads every RunRecord independently. A corrupt or partial record is moved to a `*.unreadable`
 * sibling (owner-only, bytes kept for a human) and reported as a RunFailure, so one bad file cannot
 * stop reconciliation, retry, or dispatch for the other runs.
 */
/**
 * Reads every run record. A corrupt record is moved aside only when `quarantine` is not false: a scan
 * that runs outside the tick lock must not move files a concurrent tick is reading.
 */
export async function readStatuses(directory: string, options: { quarantine?: boolean } = {}): Promise<StatusScan> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return { records: [], unreadable: [] };
    throw error;
  }
  const records: RunRecord[] = [];
  const unreadable: RunFailure[] = [];
  for (const name of names.filter((candidate) => candidate.endsWith(".json")).sort()) {
    const path = join(directory, name);
    const runId = name.slice(0, -".json".length);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error: unknown) {
      unreadable.push({ run_id: runId, error });
      continue;
    }
    const parsed = parseRunRecord(text);
    if (parsed.ok) {
      records.push(parsed.record);
      continue;
    }
    if (options.quarantine === false) {
      unreadable.push({ run_id: runId, error: new Error(`unreadable run record (${parsed.reason}); left in place`) });
      continue;
    }
    const quarantined = await quarantineRecord(directory, name);
    unreadable.push({ run_id: runId, error: new Error(`unreadable run record (${parsed.reason}); moved to ${quarantined}`) });
  }
  return { records: records.sort((first, second) => first.state_changed_at.localeCompare(second.state_changed_at)), unreadable };
}

function parseRunRecord(text: string): { ok: true; record: RunRecord } | { ok: false; reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "not a JSON object" };
  const { run_id, state, state_changed_at } = value as Record<string, unknown>;
  if (typeof run_id !== "string" || typeof state !== "string" || typeof state_changed_at !== "string") {
    return { ok: false, reason: "missing run_id, state, or state_changed_at" };
  }
  return { ok: true, record: value as RunRecord };
}

async function quarantineRecord(directory: string, name: string): Promise<string> {
  const source = join(directory, name);
  let target = join(directory, `${name}.unreadable`);
  if (await pathExists(target)) target = join(directory, `${name}.${randomUUID().slice(0, 8)}.unreadable`);
  await rename(source, target);
  await chmod(target, 0o600);
  return target;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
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

const COMMANDS = ["tick", "dry-run", "status", "stop", "resume", "verify-images", "prune", "report", "cost", "run-worker"] as const;

/** The host's period caps as of now, for status. A repository's narrower cap in its config file is applied at dispatch only. */
function budgetUsages(config: ControllerConfig, records: readonly RunRecord[], now: Date) {
  const budgets = config.budgets;
  if (budgets === undefined) return [];
  return budgetLedgerFor(budgets, (repository) => budgets.per_repository[repository] ?? {}, records)
    .usages(Object.keys(budgets.per_repository), now);
}

/**
 * The progress file the runner parent wrote in each live run's workspace. The path comes from the execution id,
 * the way the controller created the workspace, not from the record. A run whose file is absent or invalid is left
 * out, and status shows it as unknown.
 */
async function readLiveProgress(records: readonly RunRecord[], workspaceRoot: string): Promise<Map<string, StageProgress>> {
  const progress = new Map<string, StageProgress>();
  for (const record of records) {
    const executionId = record.request?.run_id;
    if (!isLiveRun(record) || typeof executionId !== "string") continue;
    const entry = await readRunProgress(workspacePathFor(workspaceRoot, executionId));
    if (entry !== undefined) progress.set(record.run_id, entry);
  }
  return progress;
}

/** Parses the optional `--json` flag of `status`. Returns undefined for anything else. */
/** A repository GitHub could not be asked for is shown as unavailable; status still prints the rest. */
async function openKnowledgePullRequests(
  source: KnowledgePullRequestSource,
  repositories: readonly string[],
): Promise<Array<{ repository: string; open: number | undefined }>> {
  const counts: Array<{ repository: string; open: number | undefined }> = [];
  for (const repository of repositories) {
    counts.push({ repository, open: await source.countOpenKnowledgePullRequests(repository).catch(() => undefined) });
  }
  return counts;
}

function parseStatus(arguments_: string[]): { json: boolean } | undefined {
  if (arguments_.length === 0) return { json: false };
  return arguments_.length === 1 && arguments_[0] === "--json" ? { json: true } : undefined;
}

/** Parses `--older-than <days>` and an optional `--dry-run`. Returns undefined for anything else. */
function parsePrune(arguments_: string[]): { olderThanDays: number; dryRun: boolean } | undefined {
  let olderThanDays: number | undefined;
  let dryRun = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--dry-run") dryRun = true;
    else if (argument === "--older-than" && /^\d+$/.test(arguments_[index + 1] ?? "")) {
      olderThanDays = Number(arguments_[index + 1]);
      index += 1;
    } else return undefined;
  }
  return olderThanDays === undefined ? undefined : { olderThanDays, dryRun };
}

/** Returns the run id of `run-worker <run_id>`, or undefined for anything else. */
function parseRunId(arguments_: string[]): string | undefined {
  if (arguments_.length !== 1) return undefined;
  try {
    assertRunId(arguments_[0]!);
  } catch {
    return undefined;
  }
  return arguments_[0];
}

/** Returns the stop reason, or undefined when `--reason <text>` is missing or empty. */
function parseReason(arguments_: string[]): string | undefined {
  if (arguments_.length !== 2 || arguments_[0] !== "--reason") return undefined;
  const reason = arguments_[1]!.trim();
  return reason.length === 0 ? undefined : reason;
}

function usage(output: NodeJS.WritableStream): number {
  output.write("Usage: aidd-autopilot <init [options]|doctor [--offline]>\n");
  output.write("Usage: aidd-autopilot controller <tick|dry-run|status [--json]|stop --reason <text>|resume|verify-images|prune --older-than <days> [--dry-run]|report --since <date|Nd|Nh> [--until <date>] [--format markdown|json]|cost [--since <date|Nd|Nh>] [--until <date>] [--by repository|day|month] [--json]|run-worker <run_id>>\n");
  return 2;
}

const invokedPath = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;
if (invokedPath === import.meta.url) process.exitCode = await runCli(process.argv.slice(2));
