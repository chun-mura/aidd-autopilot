import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { ALWAYS_HIGH_RISK_PATHS, KNOWLEDGE_BUNDLE_FILE, knowledgeBranchFor, validateRunRequest, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import {
  PermanentRunnerError,
  verifyRunArtifactDirectory,
  type LaunchedRun,
  type RunnerLauncher,
} from "@aidd-autopilot/core";
import {
  dockerHostEnvironment,
  ExecFileCommandRunner,
  RuntimeUnavailableError,
  type CommandResult,
  type CommandRunner,
} from "./command-runner.js";
import {
  DENIAL_RESERVE_BYTES,
  DENIAL_RESERVE_FILES,
  digestOf,
  EGRESS_DENIAL_ARTIFACT,
  parseStageLog,
  renderEgressDenials,
  unavailableStageLog,
  type StageLog,
} from "./egress-denials.js";
import { RunEgress } from "./egress-proxy.js";
import {
  PREPARED_BUNDLE_FILE,
  PREPARED_INPUT_DIRECTORY,
  readBounded,
  readPreparedBase,
} from "./prepared-base.js";
import {
  RUN_ID_LABEL,
  STAGE_LABEL,
  resourceRunId,
  runDocker,
  runResourceNames,
  teardownRun,
  type RunLeftovers,
  type RunResourceNames,
  type RunStage,
} from "./run-resources.js";
import { writeRunProgress } from "./run-progress.js";

/**
 * Per-run staged runtime. One run is a sequence of short-lived containers (seed, deps, agent,
 * ingest, publish). Each stage has its own network policy, its own proxy, and only the mounts and
 * secrets it needs. Everything the run created is removed by its run label in a `finally`, and the
 * removal is counted.
 */

/** UIDs fixed in image/Dockerfile. The workflow identity never equals the node image's uid 1000. */
export const WORKFLOW_UID = 10001;
export const COORDINATOR_UID = 10000;

const CONTAINER_INPUT = "/run/aidd-input";
const CONTAINER_OUTPUT = "/run/aidd-output";
const CONTAINER_PUBLISH = "/run/aidd-publish";
const CONTAINER_QUARANTINE = "/quarantine";
const CONTAINER_SCRATCH = "/scratch";
const CONTAINER_WORKSPACE = "/workspace";
const CONTAINER_REPO = "/workspace/repo";
const CONTAINER_WORKFLOW_HOME = "/home/workflow";
const CONTAINER_COORDINATOR_HOME = "/home/coordinator";
const CONTAINER_CLAUDE_CONFIG = "/claude-config";
const CONTAINER_CLAUDE_SEED = "/opt/claude-seed";
const CONTAINER_TESTING_REMOTE = "/run/aidd-test-remote";
const CONTAINER_PATH = "/usr/local/bin:/usr/bin:/bin";
const CONTAINER_NODE = "/usr/local/bin/node";
const CONTAINER_WORKFLOW_JS = "/opt/aidd-autopilot/workflow.js";
const CONTAINER_INGEST_JS = "/opt/aidd-autopilot/ingest.js";
const CONTAINER_PUBLISH_JS = "/opt/aidd-autopilot/publish.js";
const NOFILE_LIMIT = "nofile=1024:4096";
const ENVELOPE_SCHEMA = "aidd-runner-secrets/v1";

const REQUEST_FILE = "request.json";
const BRANCH_BUNDLE_FILE = "branch.bundle";
const KNOWLEDGE_BUNDLE = KNOWLEDGE_BUNDLE_FILE;
/** At most this many work-branch knowledge paths are passed on to the pull request body. */
const MAX_TOUCHED_KNOWLEDGE_PATHS = 20;
const INGEST_REPORT_FILE = "ingest-report.json";
const LIMITS_FILE = "limits.json";
const VERIFIED_DIRECTORY = "verified";
const PUBLISH_DIRECTORY = "publish";
const QUARANTINE_DIRECTORY = "quarantine";
const INGEST_OK = 0;
const INGEST_REJECT = 1;

const SEED_SCRIPT = [
  "set -eu",
  `git init -q ${CONTAINER_REPO}`,
  `cd ${CONTAINER_REPO}`,
  `git -c core.hooksPath=/dev/null fetch -q --no-tags ${CONTAINER_INPUT}/${PREPARED_BUNDLE_FILE} refs/heads/aidd-base:refs/heads/aidd-base`,
  "git -c core.hooksPath=/dev/null checkout -q -b \"$1\" \"$2\"",
  "git remote add origin \"$3\"",
].join("\n");

/**
 * The deps stage's default command. Without a declared setup it is the npm default that predates setup,
 * and the flag stays spelled out so that run is unchanged. With a setup that declares no commands, the
 * same default runs and install scripts follow `allow_install_scripts`.
 */
function npmDefaultScript(ignoreScripts: boolean): string {
  return [
    "set -eu",
    `cd ${CONTAINER_REPO}`,
    `if [ -f package-lock.json ]; then exec npm ci ${ignoreScripts ? "--ignore-scripts " : ""}--no-audit --no-fund; fi`,
  ].join("\n");
}

/**
 * Caches and the venv live on the workspace volume but outside the repository's tree or excluded from
 * it, so no commit can carry them. The deps stage fills them, and the agent stage (no package network)
 * reads them. Only a repository that declares a setup gets them; without one nothing changes.
 */
const CONTAINER_CACHE = "/workspace/cache";
const SETUP_VENV_EXCLUDE = "/.venv/";
const SETUP_PATH = `${CONTAINER_PATH}:/workspace/repo/.venv/bin`;
const SHARED_SETUP_ENVIRONMENT: Record<string, string> = {
  GOPATH: `${CONTAINER_CACHE}/go`,
  GOMODCACHE: `${CONTAINER_CACHE}/go/pkg/mod`,
  GOCACHE: `${CONTAINER_CACHE}/go-build`,
  GOTMPDIR: `${CONTAINER_CACHE}/go-tmp`,
  PIP_CACHE_DIR: `${CONTAINER_CACHE}/pip`,
  PATH: SETUP_PATH,
};

/** Runs each declared command in its own shell, in the repository. The first failure stops the stage. */
const SETUP_COMMANDS_SCRIPT = [
  "set -eu",
  `cd ${CONTAINER_REPO}`,
  `mkdir -p .git/info && printf '%s\\n' '${SETUP_VENV_EXCLUDE}' >> .git/info/exclude`,
  `mkdir -p ${CONTAINER_CACHE}/go-tmp ${CONTAINER_CACHE}/pip`,
  'for cmd in "$@"; do sh -c "$cmd"; done',
].join("\n");

const DEFAULT_STAGE_TIMEOUT_MS = { seed: 300_000, deps: 900_000, publish: 300_000 } as const;
const DEFAULT_GRACE_SECONDS = 60;
/** Publish stage time kept back from the CLI's time budget for starting the container and finishing the CLI. */
const PUBLISH_STAGE_MARGIN_MS = 30_000;
/** Clock skew allowance between the host and GitHub on top of the publish stage's own timeout. */
const CREDENTIAL_EXPIRY_MARGIN_MS = 60_000;

// Root owns the config directory, and the workflow group may write in it. The setgid bit makes
// every entry the runner copies there inherit the workflow group (the runner has no CAP_CHOWN).
const WORKFLOW_CLAUDE_HOME_OPTIONS = `rw,nosuid,nodev,uid=0,gid=${WORKFLOW_UID},mode=2770`;

export interface StagedRunnerLimits {
  /** Fractional CPU count passed to --cpus. */
  cpus: number;
  /** Docker memory size, used for both --memory and --memory-swap (no swap). */
  memory: string;
  pidsLimit: number;
  workspaceSize: string;
  tmpSize: string;
  outputSize: string;
  /** Per-file limit for every artifact except the branch bundle. */
  maxArtifactBytes: number;
  /** Size limit for the branch bundle, which carries the full history. */
  maxBundleBytes: number;
  maxArtifactFiles: number;
  ingestTimeoutSeconds: number;
  /** Host-side grace added to max_wall_clock_seconds before the agent stage is killed. */
  graceSeconds?: number;
}

export interface StagedRunnerEgress {
  deps: readonly string[];
  agent: readonly string[];
  publish: readonly string[];
}

export interface StagedRunnerOptions {
  /** Runner image, pinned by digest. */
  image: string;
  /** Egress proxy image, pinned by digest. */
  proxyImage: string;
  /** Absolute path of the container runtime binary. */
  runtime: string;
  /** argv[0] for the runtime binary; see DockerOptions.runtimeArgv0. */
  runtimeArgv0?: string | undefined;
  /** Directory that receives each run's verified artifacts: <artifactRoot>/<run_id>. */
  artifactRoot: string;
  egress: StagedRunnerEgress;
  limits: StagedRunnerLimits;
  /** Model credential. Sent to the agent stage on stdin only. */
  modelToken: string;
  modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY";
  /**
   * Issues the publish stage's credential for one repository. It is asked for right before that stage,
   * after the emergency-stop check, so a long agent stage never uses up its lifetime. The credential
   * goes to the publish stage on stdin only.
   */
  runnerGitHubCredential: (repository: string) => Promise<RunnerGitHubCredential>;
  /**
   * Revokes the credential once the publish stage has finished or was refused before it started. A
   * failed revocation is reported through `warn` without the token and does not change the run outcome.
   */
  revokeRunnerGitHubCredential: (credential: RunnerGitHubCredential) => Promise<void>;
  /** Operator warnings that do not change a run's outcome. Defaults to stderr. */
  warn?: (message: string) => void;
  /** Shadow runs never publish a branch. */
  shadowMode?: boolean;
  commandRunner?: CommandRunner;
  environment?: NodeJS.ProcessEnv;
  now?: () => Date;
  stageTimeoutsMs?: Partial<Record<"seed" | "deps" | "publish", number>>;
  /**
   * Tests only, never set from configuration. `localPublishRemote` publishes to an absolute path on
   * the host (a local bare repository) through a bind mount. `publishRemote` publishes to one exact
   * URL, such as an HTTPS host the test allowlists, so the real proxy path is exercised.
   */
  testing?: { localPublishRemote: string } | { publishRemote: string };
  /**
   * Asked before every stage container starts, so a stop that lands mid-run prevents the next stage,
   * and in particular the publish stage. A true answer ends the run with EmergencyStopError.
   */
  emergencyStopRequested?: (stage: RunStage) => Promise<boolean>;
}

export interface RunnerGitHubCredential {
  token: string;
  expires_at: string;
}

export interface StageLimits {
  exit_code: number;
  timed_out: boolean;
  oom_killed: boolean;
  host_config: Record<string, unknown>;
}

interface ActiveRun {
  resourceId: string;
  outcome: Promise<{ ok: true; result: RunResult } | { ok: false; error: unknown }>;
}

interface RunContext {
  runId: string;
  resourceId: string;
  names: RunResourceNames;
  repository: string;
  branch: string;
  baseSha: string;
  maxWallClockSeconds: number;
  root: string;
  artifactDirectory: string;
  stages: Record<string, StageLimits>;
  startedAt: string;
  /** Set only when the agent container is about to start, so the model may have been called. */
  agentStarted: boolean;
  /** The repository's declared deps setup, already within the host limits. Absent when none is declared. */
  setup: RunRequest["setup"];
  /** Knowledge settings pinned in the request (Issue #30). Absent when the repository declares none. */
  knowledge: RunRequest["knowledge"];
  /**
   * Changes the parent makes to the verified result (Issue #30): knowledge outcomes from ingest and publish. Applied
   * with the denial record, so the manifest and result.json stay consistent.
   */
  resultPatch: { set: Record<string, string>; remove: string[]; dropFiles: string[] };
  /** The run's pinned `review_risk.high_risk_paths`, handed to ingest so the path match never comes from the agent stage. */
  highRiskPaths: readonly string[];
  /** Rules ingest matched, set once its report is read; written into result.json as `risk_path_matches`. */
  riskPathMatches?: string[];
  /** One entry per proxy stage, read before that proxy is removed. A read that failed is recorded as unavailable. */
  stageLogs: StageLog[];
  /** Credentials issued for this run only. Kept out of arguments and redacted like the configured ones. */
  secrets: string[];
  /**
   * Set for a follow-up, which adds commits to an existing pull request branch from its pinned head (the base
   * commit here). Only a succeeded result is published, and only if the remote branch is still at that head.
   */
  followUp: boolean;
}

interface StageSpec {
  stage: RunStage;
  network: string;
  user: string;
  entrypoint?: string;
  arguments: string[];
  environment: Record<string, string>;
  /** Bind mounts only. Run volumes are attached through `volumesFrom`. */
  mounts: string[];
  /** Holder containers whose run volumes this stage mounts. A `:ro` suffix mounts read-only. */
  volumesFrom: string[];
  tmpfs: string[];
  capabilities?: string[];
  stdin?: string;
  timeoutMs: number;
}

/** Each run starts two of these idle holders (workspace and output). Exported for the host capacity check. */
export const HOLDER_LIMITS = { cpus: "0.1", memory: "64m", pidsLimit: 32 } as const;
export const HOLDERS_PER_RUN = 2;

export class RunnerVanishedError extends PermanentRunnerError {
  constructor(stage: string) {
    super(`Runner container vanished during the ${stage} stage`);
    this.name = "RunnerVanishedError";
  }
}

/**
 * A stop was in force before a stage could start. The run is not published. It is permanent so it is
 * never retried as an infrastructure failure, and the controller ends it with the stop's reason.
 */
export class EmergencyStopError extends PermanentRunnerError {
  constructor(stage: string) {
    super(`Emergency stop is in force; the ${stage} stage did not start`);
    this.name = "EmergencyStopError";
  }
}

export class StagedDockerRunner implements RunnerLauncher {
  private readonly commandRunner: CommandRunner;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly egress: RunEgress;
  private readonly now: () => Date;
  private readonly runs = new Map<string, ActiveRun>();
  /** Run ids whose launch is in progress. Claimed before the first await that follows the check. */
  private readonly launching = new Set<string>();
  private readonly secrets: string[];

  constructor(private readonly options: StagedRunnerOptions) {
    if (!isAbsolute(options.runtime)) throw new Error("Container runtime must be an absolute path");
    if (!isAbsolute(options.artifactRoot)) throw new Error("Artifact root must be absolute");
    if (options.limits.maxArtifactFiles <= DENIAL_RESERVE_FILES) throw new Error("maxArtifactFiles must leave room for the denial record");
    if (options.limits.maxArtifactBytes <= DENIAL_RESERVE_BYTES) throw new Error("maxArtifactBytes must leave room for the denial record");
    this.commandRunner = options.commandRunner ?? new ExecFileCommandRunner();
    this.environment = options.environment ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.egress = new RunEgress({
      image: options.proxyImage,
      runtime: options.runtime,
      runtimeArgv0: options.runtimeArgv0,
      commandRunner: this.commandRunner,
      environment: this.environment,
    });
    if (options.modelToken.length === 0) throw new Error("Model credential is required");
    this.secrets = [options.modelToken];
  }

  async launch(requestPath: string): Promise<LaunchedRun> {
    const request = await this.readRequest(requestPath);
    // The check and the claim have no await between them. Two launches of one run id that both
    // passed an earlier check would otherwise each start a pipeline, and the second's teardown
    // would remove the first run's containers by label.
    if (this.runs.has(request.run_id) || this.launching.has(request.run_id)) {
      throw new Error(`Runner is already active: ${request.run_id}`);
    }
    this.launching.add(request.run_id);
    try {
      return await this.start(request);
    } finally {
      this.launching.delete(request.run_id);
    }
  }

  private async start(request: RunRequest): Promise<LaunchedRun> {
    const workingDirectory = resolve(request.workspace.working_dir ?? "");
    const prepared = await readPreparedBase(workingDirectory, request.task.repository);
    if (request.follow_up !== undefined && prepared.base_sha !== request.follow_up.head_sha) {
      throw new Error("Prepared base is not the pinned pull request head");
    }
    await writeContainerRequest(workingDirectory, request);

    const resourceId = resourceRunIdFor(request.run_id);
    const context: RunContext = {
      runId: request.run_id,
      resourceId,
      names: runResourceNames(resourceId),
      repository: request.task.repository,
      branch: request.workspace.branch,
      baseSha: prepared.base_sha,
      maxWallClockSeconds: request.limits.max_wall_clock_seconds,
      root: workingDirectory,
      artifactDirectory: resolve(request.workspace.artifact_dir),
      stages: {},
      startedAt: this.now().toISOString(),
      agentStarted: false,
      setup: request.setup,
      knowledge: request.knowledge,
      resultPatch: { set: {}, remove: [], dropFiles: [] },
      highRiskPaths: request.review_risk?.high_risk_paths ?? [],
      stageLogs: [],
      secrets: [],
      followUp: request.kind === "follow_up",
    };
    const outcome = this.execute(context).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    this.runs.set(request.run_id, { resourceId, outcome });
    return { run_id: request.run_id, base_sha: prepared.base_sha };
  }

  async collect(run: LaunchedRun): Promise<unknown> {
    const active = this.runs.get(run.run_id);
    if (active === undefined) {
      throw new PermanentRunnerError(`Runner state is not recoverable after a controller restart: ${run.run_id}`);
    }
    const settled = await active.outcome;
    if (!settled.ok) throw settled.error;
    return settled.result;
  }

  async cleanup(run: LaunchedRun): Promise<void> {
    const active = this.runs.get(run.run_id);
    const resourceId = active?.resourceId ?? resourceRunIdFor(run.run_id);
    if (active !== undefined) {
      // A run still in flight is stopped first, so its pipeline ends and its own teardown runs.
      await this.removeRunContainers(resourceId);
      await active.outcome;
      this.runs.delete(run.run_id);
    }
    const leftovers = await teardownRun(resourceId, this.dockerOptions());
    if (leftoverCount(leftovers) > 0) throw new Error(`Run resources remain after cleanup: ${run.run_id}`);
  }

  /**
   * Anything that escapes the run is permanent: a retry would re-run the same host-side failure and could
   * repeat the same message to the Issue. The message is the redacted cause, never a raw error.
   */
  private async execute(context: RunContext): Promise<RunResult> {
    try {
      return await this.settle(context);
    } catch (error: unknown) {
      if (error instanceof PermanentRunnerError) throw error;
      throw new PermanentRunnerError(this.causeOf(error, context));
    }
  }

  private async settle(context: RunContext): Promise<RunResult> {
    let result: RunResult | undefined;
    let primary: unknown;
    try {
      result = await this.stages(context);
    } catch (error: unknown) {
      primary = error;
    }

    let leftovers: RunLeftovers | undefined;
    let teardownFailed = false;
    try {
      leftovers = await teardownRun(context.resourceId, this.dockerOptions());
    } catch {
      teardownFailed = true;
    }
    await this.writeLimits(context, leftovers, result?.status ?? "failed");
    await removeTransientDirectories(context.root);

    if (primary !== undefined) {
      // Only a clean teardown may hand the run back for another attempt, so no resource is left behind.
      const cleanTeardown = !teardownFailed && leftovers !== undefined && leftoverCount(leftovers) === 0;
      if (cleanTeardown && isRetryableBeforeAgent(context, primary)) {
        return this.writeTerminalResult(context, "failed", {
          failure_code: "runner_infrastructure",
          failure_kind: "retryable_external",
          total_cost: "0",
          message: `Runner infrastructure failed before the agent stage started: ${this.causeOf(primary, context)}`,
        });
      }
      // A stop decides the run's outcome in the controller, and a missing runtime is an operator fault that
      // is not a run outcome, so both keep throwing. Any other stage failure ends the run as a failed result,
      // so the egress denials each proxy logged before the failure reach the run's artifacts.
      if (primary instanceof EmergencyStopError || primary instanceof RuntimeUnavailableError) throw asPermanent(primary);
      return this.writeTerminalResult(context, "failed", {
        failure_code: "runner_stage_failed",
        message: `Runner stage failed before a result was produced: ${this.causeOf(primary, context)}`,
      });
    }
    if (teardownFailed) throw new PermanentRunnerError(`Run teardown failed: ${context.runId}`);
    if (leftovers === undefined || leftoverCount(leftovers) > 0) {
      throw new PermanentRunnerError(`Run resources remain after teardown: ${context.runId}`);
    }
    if (result === undefined) throw new PermanentRunnerError(`Run produced no result: ${context.runId}`);
    return result;
  }

  /**
   * The underlying failure for the operator, with printable characters only, every credential
   * replaced, and a fixed length bound. Pre-agent errors can carry a seed or deps stderr tail, which
   * is the only stage output that reaches here; the agent and publish stages never do.
   */
  private causeOf(error: unknown, context: RunContext): string {
    let text = (error instanceof Error ? error.message : "unknown failure").replace(/[^\x20-\x7e]/g, "");
    for (const secret of [...this.secrets, ...context.secrets]) text = text.split(secret).join("[redacted]");
    // The Issue receives this text, so no absolute path of the host may appear in it.
    text = text.replace(HOST_PATH, "[path]");
    return text.slice(0, MAX_CAUSE_LENGTH);
  }

  private async stages(context: RunContext): Promise<RunResult> {
    const { names, resourceId } = context;
    await this.egress.ensureNetwork(resourceId);
    // Mode 0755, not 0700: the agent stage's parent is root without CAP_DAC_OVERRIDE, and it must be
    // able to traverse the workspace to start the workflow child and to bundle its branch.
    await this.createVolume(names.workspaceVolume, this.options.limits.workspaceSize, WORKFLOW_UID, WORKFLOW_UID, "0755", resourceId);
    await this.createVolume(names.outputVolume, this.options.limits.outputSize, 0, 0, "0700", resourceId);
    await this.startHolders(context);

    const seed = await this.runStage(context, this.seedSpec(context));
    if (seed.exitCode !== 0) throw new PermanentRunnerError(`Seed stage failed with exit ${seed.exitCode}: ${seed.stderrTail}`);

    const deps = await this.withProxy(context, "deps", this.options.egress.deps, (proxy) => this.runStage(context, this.depsSpec(context, proxy)));
    if (deps.exitCode !== 0) throw new PermanentRunnerError(`Dependency stage failed with exit ${deps.exitCode}: ${deps.stderrTail}`);

    const agent = await this.withProxy(context, "agent", this.options.egress.agent, (proxy) => {
      context.agentStarted = true;
      return this.runStage(context, this.agentSpec(context, proxy));
    });

    const quarantine = join(context.root, QUARANTINE_DIRECTORY);
    await mkdir(quarantine, { recursive: true, mode: 0o700 });
    const ingest = await this.runStage(context, this.ingestSpec(context));
    if (ingest.exitCode !== INGEST_OK && ingest.exitCode !== INGEST_REJECT) {
      throw new PermanentRunnerError(`Ingest stage failed with exit ${ingest.exitCode}`);
    }
    const report = await readIngestReport(quarantine, context.highRiskPaths);
    if (report === undefined) throw new PermanentRunnerError("Ingest stage wrote no report");
    if (report.verdict === "accept" && report.riskPathMatches !== undefined) context.riskPathMatches = report.riskPathMatches;

    if (report.verdict !== "accept") {
      return this.writeBlockedResult(context, blockedCodeFor(agent), report.reason);
    }

    const verifiedDirectory = join(context.root, VERIFIED_DIRECTORY);
    const verified = await this.verifyQuarantine(context, verifiedDirectory);
    await assertNoReservedName(verifiedDirectory);
    const knowledgeTip = this.applyIngestKnowledge(context, report, verified.status === "succeeded" && !this.options.shadowMode);
    // The record is written and verified before anything is published, so a record that does not fit fails
    // before a branch exists. Publish's own proxy is read only after it runs, so the record is rewritten below.
    await this.recordDenials(context, verifiedDirectory);
    const bundlePresent = await entryExists(join(verifiedDirectory, BRANCH_BUNDLE_FILE));
    // A split_proposed result is published like a succeeded one: its branch becomes the design-document pull request.
    const opensPullRequest = verified.status === "succeeded" || verified.status === "split_proposed";
    if (opensPullRequest && !bundlePresent) {
      throw new PermanentRunnerError(`${verified.status} result has no verified branch bundle`);
    }
    // Only a verified branch with commits is published; a blocked result publishes its WIP branch
    // only when the bundle itself was accepted. A follow-up's branch is an open pull request under review,
    // so only its succeeded result is published there; no_changes never has a bundle.
    const publishable = opensPullRequest || (!context.followUp && verified.status === "blocked");
    if (!this.options.shadowMode && bundlePresent && publishable) {
      if (report.tip === undefined) throw new PermanentRunnerError("Ingest accepted a bundle without a tip");
      await this.publish(context, verifiedDirectory, report.tip, knowledgeTip);
    }

    await this.recordDenials(context, verifiedDirectory);
    await commitVerified(verifiedDirectory, context.artifactDirectory);
    return verifyRunArtifactDirectory(context.artifactDirectory, context.runId, this.artifactLimits());
  }

  private seedSpec(context: RunContext): StageSpec {
    return {
      stage: "seed",
      network: "none",
      user: `${WORKFLOW_UID}:${WORKFLOW_UID}`,
      entrypoint: "/bin/sh",
      arguments: ["-c", SEED_SCRIPT, "sh", context.branch, context.baseSha, `https://github.com/${context.repository}.git`],
      environment: { PATH: CONTAINER_PATH, HOME: CONTAINER_WORKFLOW_HOME },
      mounts: [bindMount(join(context.root, PREPARED_INPUT_DIRECTORY), CONTAINER_INPUT, true)],
      volumesFrom: [context.names.workspaceHolder],
      tmpfs: [tmpMount(this.options.limits.tmpSize), workflowHomeMount(this.options.limits.tmpSize)],
      timeoutMs: this.options.stageTimeoutsMs?.seed ?? DEFAULT_STAGE_TIMEOUT_MS.seed,
    };
  }

  private depsSpec(context: RunContext, proxyUrl: string): StageSpec {
    const setup = context.setup;
    const commands = setup?.commands ?? [];
    // Install scripts stay off unless the repository opts in. The variable covers every npm call a
    // declared command makes, not only the default `npm ci`.
    const npmEnvironment = setup !== undefined && !setup.allow_install_scripts ? { npm_config_ignore_scripts: "true" } : {};
    const scriptArguments = commands.length > 0
      ? ["-c", SETUP_COMMANDS_SCRIPT, "sh", ...commands]
      : ["-c", npmDefaultScript(setup === undefined || !setup.allow_install_scripts)];
    // The request's timeout is within the host limit already; the host value stays a ceiling here too.
    const hostTimeoutMs = this.options.stageTimeoutsMs?.deps ?? DEFAULT_STAGE_TIMEOUT_MS.deps;
    const timeoutMs = setup === undefined ? hostTimeoutMs : Math.min(hostTimeoutMs, setup.timeout_seconds * 1000);
    return {
      stage: "deps",
      network: context.names.network,
      user: `${WORKFLOW_UID}:${WORKFLOW_UID}`,
      entrypoint: "/bin/sh",
      arguments: scriptArguments,
      environment: {
        ...proxyEnvironment(proxyUrl),
        ...npmEnvironment,
        PATH: CONTAINER_PATH,
        HOME: CONTAINER_WORKFLOW_HOME,
        ...(setup === undefined ? {} : SHARED_SETUP_ENVIRONMENT),
      },
      mounts: [],
      volumesFrom: [context.names.workspaceHolder],
      tmpfs: [tmpMount(this.options.limits.tmpSize), workflowHomeMount(this.options.limits.tmpSize)],
      timeoutMs,
    };
  }

  private agentSpec(context: RunContext, proxyUrl: string): StageSpec {
    const graceSeconds = this.options.limits.graceSeconds ?? DEFAULT_GRACE_SECONDS;
    return {
      stage: "agent",
      network: context.names.network,
      // The parent runs as root only to switch the workflow child to its own uid. It holds
      // nothing else: SETUID and SETGID are the only capabilities added to this stage.
      user: "0:0",
      capabilities: ["SETUID", "SETGID"],
      arguments: ["--request", `${CONTAINER_INPUT}/${REQUEST_FILE}`],
      environment: {
        ...proxyEnvironment(proxyUrl),
        PATH: CONTAINER_PATH,
        HOME: CONTAINER_WORKFLOW_HOME,
        // Modules and wheels were fetched by the deps stage. The agent stage has no package network,
        // so Go fails fast on a missing module instead of trying the proxy.
        ...(context.setup === undefined ? {} : { ...SHARED_SETUP_ENVIRONMENT, GOPROXY: "off" }),
        CLAUDE_CONFIG_DIR: CONTAINER_CLAUDE_CONFIG,
        AIDD_RUNNER_CONFIG_SEED: CONTAINER_CLAUDE_SEED,
        AIDD_RUNNER_ARTIFACT_DIR: CONTAINER_OUTPUT,
        AIDD_RUNNER_WORKFLOW_UID: String(WORKFLOW_UID),
        AIDD_RUNNER_WORKFLOW_GID: String(WORKFLOW_UID),
        AIDD_RUNNER_WORKFLOW_COMMAND: CONTAINER_NODE,
        AIDD_RUNNER_WORKFLOW_ARGUMENTS: JSON.stringify([CONTAINER_WORKFLOW_JS]),
        AIDD_RUNNER_MODEL_ENV: this.options.modelEnvironmentName,
        AIDD_RUNNER_BASE_SHA: context.baseSha,
        ...(this.options.shadowMode === true ? { AIDD_AUTOPILOT_SHADOW: "1" } : {}),
      },
      mounts: [bindMount(join(context.root, PREPARED_INPUT_DIRECTORY), CONTAINER_INPUT, true)],
      volumesFrom: [context.names.workspaceHolder, context.names.outputHolder],
      tmpfs: [
        tmpMount(this.options.limits.tmpSize),
        workflowHomeMount(this.options.limits.tmpSize),
        `${CONTAINER_CLAUDE_CONFIG}:${WORKFLOW_CLAUDE_HOME_OPTIONS},size=${this.options.limits.tmpSize}`,
      ],
      stdin: envelopeLine({ model_token: this.options.modelToken }),
      timeoutMs: (context.maxWallClockSeconds + graceSeconds) * 1000,
    };
  }

  private ingestSpec(context: RunContext): StageSpec {
    const limits = this.options.limits;
    return {
      stage: "ingest",
      network: "none",
      user: "0:0",
      entrypoint: CONTAINER_NODE,
      arguments: [
        CONTAINER_INGEST_JS,
        "--input", CONTAINER_OUTPUT,
        "--output", CONTAINER_QUARANTINE,
        "--base", context.baseSha,
        "--branch", context.branch,
        "--scratch-dir", CONTAINER_SCRATCH,
        // The agent's output is held to the limits less the room the parent keeps for its denial file, so the
        // file fits after ingest and the committed directory never exceeds the limits.
        "--max-total-bytes", String(limits.maxArtifactBytes - DENIAL_RESERVE_BYTES),
        "--max-file-bytes", String(limits.maxArtifactBytes),
        "--max-bundle-bytes", String(limits.maxBundleBytes),
        "--max-files", String(limits.maxArtifactFiles - DENIAL_RESERVE_FILES),
        "--wall-clock-ms", String(limits.ingestTimeoutSeconds * 1000),
        ...knowledgeIngestArguments(context),
        ...context.highRiskPaths.flatMap((pattern) => ["--high-risk-path", pattern]),
      ],
      environment: { PATH: CONTAINER_PATH, HOME: CONTAINER_SCRATCH },
      mounts: [bindMount(join(context.root, QUARANTINE_DIRECTORY), CONTAINER_QUARANTINE, false)],
      volumesFrom: [`${context.names.outputHolder}:ro`],
      // The scratch copy of the bundle and its fetched pack are both on this tmpfs, so it is sized
      // from the bundle cap rather than from tmp_size.
      tmpfs: [tmpMount(limits.tmpSize), `${CONTAINER_SCRATCH}:rw,noexec,nosuid,nodev,size=${ingestScratchSize(limits)}`],
      timeoutMs: (limits.ingestTimeoutSeconds + (limits.graceSeconds ?? DEFAULT_GRACE_SECONDS)) * 1000,
    };
  }

  private publishSpec(
    context: RunContext,
    proxyUrl: string,
    publishDirectory: string,
    tip: string,
    credential: RunnerGitHubCredential,
    knowledgeTip: string | undefined,
  ): StageSpec {
    const testing = this.options.testing;
    const localRemote = testing !== undefined && "localPublishRemote" in testing ? testing.localPublishRemote : undefined;
    const testRemote = testing !== undefined && "publishRemote" in testing ? testing.publishRemote : undefined;
    const remote = testing === undefined
      ? `https://github.com/${context.repository}.git`
      : testRemote ?? CONTAINER_TESTING_REMOTE;
    const testingArguments = testRemote !== undefined
      ? ["--testing-remote", testRemote]
      : localRemote !== undefined ? ["--testing-local-remote", CONTAINER_TESTING_REMOTE] : [];
    return {
      stage: "publish",
      network: context.names.network,
      user: `${COORDINATOR_UID}:${COORDINATOR_UID}`,
      entrypoint: CONTAINER_NODE,
      arguments: [
        CONTAINER_PUBLISH_JS,
        "--bundle", `${CONTAINER_PUBLISH}/${BRANCH_BUNDLE_FILE}`,
        "--branch", context.branch,
        "--expected-tip", tip,
        ...(context.followUp ? ["--expected-remote-tip", context.baseSha] : []),
        "--remote", remote,
        ...(knowledgeTip === undefined ? [] : [
          "--knowledge-bundle", `${CONTAINER_PUBLISH}/${KNOWLEDGE_BUNDLE}`,
          "--knowledge-branch", knowledgeBranchFor(context.branch),
          "--knowledge-expected-tip", knowledgeTip,
          // The knowledge push only uses what is left of the stage, so it cannot get the stage killed after the
          // work branch was pushed. The margin covers container start and the CLI's own work around the pushes.
          "--time-budget-ms", String(Math.max(1, this.publishTimeoutMs() - PUBLISH_STAGE_MARGIN_MS)),
        ]),
        ...testingArguments,
      ],
      environment: {
        ...proxyEnvironment(proxyUrl),
        PATH: CONTAINER_PATH,
        HOME: CONTAINER_COORDINATOR_HOME,
      },
      mounts: [
        bindMount(publishDirectory, CONTAINER_PUBLISH, true),
        ...(localRemote === undefined ? [] : [bindMount(localRemote, CONTAINER_TESTING_REMOTE, false)]),
      ],
      volumesFrom: [],
      tmpfs: [
        tmpMount(this.options.limits.tmpSize),
        `${CONTAINER_COORDINATOR_HOME}:rw,nosuid,nodev,uid=${COORDINATOR_UID},gid=${COORDINATOR_UID},mode=0700,size=${this.options.limits.tmpSize}`,
      ],
      stdin: envelopeLine({ token: credential.token, expires_at: credential.expires_at }),
      timeoutMs: this.publishTimeoutMs(),
    };
  }

  private async publish(context: RunContext, verifiedDirectory: string, tip: string, knowledgeTip: string | undefined): Promise<void> {
    const publishDirectory = join(context.root, PUBLISH_DIRECTORY);
    await mkdir(publishDirectory, { recursive: true, mode: 0o755 });
    await copyFile(join(verifiedDirectory, BRANCH_BUNDLE_FILE), join(publishDirectory, BRANCH_BUNDLE_FILE), constants.COPYFILE_EXCL);
    await chmod(join(publishDirectory, BRANCH_BUNDLE_FILE), 0o444);
    if (knowledgeTip !== undefined) {
      await copyFile(join(verifiedDirectory, KNOWLEDGE_BUNDLE), join(publishDirectory, KNOWLEDGE_BUNDLE), constants.COPYFILE_EXCL);
      await chmod(join(publishDirectory, KNOWLEDGE_BUNDLE), 0o444);
    }
    // runStage checks the stop again; this check keeps a credential from being issued under a stop.
    if (await this.options.emergencyStopRequested?.("publish") === true) throw new EmergencyStopError("publish");
    const credential = await this.issueRunnerCredential(context);
    let result: Awaited<ReturnType<StagedDockerRunner["runStage"]>>;
    try {
      this.assertCredentialLifetime(credential);
      result = await this.withProxy(context, "publish", this.options.egress.publish, (proxy) => this.runStage(
        context,
        this.publishSpec(context, proxy, publishDirectory, tip, credential, knowledgeTip),
      ));
    } finally {
      await this.options.revokeRunnerGitHubCredential(credential).catch((error: unknown) => {
        (this.options.warn ?? warnOnStderr)(`Runner GitHub credential for run ${context.runId} could not be revoked: ${this.causeOf(error, context)}`);
      });
    }
    if (knowledgeTip !== undefined && result.exitCode === 0 && result.knowledge !== "published") {
      // The work branch is published; only the proposal is dropped, so no knowledge pull request is opened.
      this.rejectKnowledge(context, result.knowledge === "" ? "publish-failed" : `publish-failed:${result.knowledge}`);
    }
    if (result.exitCode !== 0) {
      const outcome = result.outcome === "" ? "" : ` (${result.outcome})`;
      throw new PermanentRunnerError(`Publish stage failed with exit ${result.exitCode}${outcome}`);
    }
  }

  /**
   * Records ingest's knowledge findings in the result patch and returns the knowledge tip to publish, if any. The
   * work branch's knowledge paths come from ingest, never from the agent. A proposal that ingest rejected, that the
   * run may not publish (not succeeded, shadow), or that has no accepted tip is dropped with its bundle.
   */
  private applyIngestKnowledge(context: RunContext, report: IngestReport, publishable: boolean): string | undefined {
    const knowledge = report.knowledge;
    // The branch, its files, and the knowledge paths come only from ingest; whatever the agent wrote for them is removed.
    context.resultPatch.remove.push("knowledge_branch", "knowledge_paths_touched", "knowledge_files");
    if (knowledge === undefined) return undefined;
    if (knowledge.touched_paths.length > 0) {
      context.resultPatch.set.knowledge_paths_touched = JSON.stringify(knowledge.touched_paths.slice(0, MAX_TOUCHED_KNOWLEDGE_PATHS));
    }
    const proposal = knowledge.proposal;
    if (proposal === undefined) return undefined;
    if (proposal.verdict !== "accept" || proposal.tip === undefined) {
      this.rejectKnowledge(context, proposal.reason ?? "ingest-rejected");
      return undefined;
    }
    if (!publishable) {
      this.rejectKnowledge(context, "not-published");
      return undefined;
    }
    context.resultPatch.set.knowledge_branch = knowledgeBranchFor(context.branch);
    context.resultPatch.set.knowledge_files = JSON.stringify(proposal.files);
    return proposal.tip;
  }

  private rejectKnowledge(context: RunContext, reason: string): void {
    delete context.resultPatch.set.knowledge_branch;
    delete context.resultPatch.set.knowledge_files;
    context.resultPatch.set.knowledge_rejected = reason;
    if (!context.resultPatch.dropFiles.includes(KNOWLEDGE_BUNDLE)) context.resultPatch.dropFiles.push(KNOWLEDGE_BUNDLE);
  }

  /** Issues the run's credential and registers its token for argument checks and redaction. */
  private async issueRunnerCredential(context: RunContext): Promise<RunnerGitHubCredential> {
    let credential: RunnerGitHubCredential;
    try {
      credential = await this.options.runnerGitHubCredential(context.repository);
    } catch (error: unknown) {
      throw new PermanentRunnerError(`Runner GitHub credential could not be issued: ${this.causeOf(error, context)}`);
    }
    context.secrets.push(credential.token);
    return credential;
  }

  /** Refuses a credential that could expire while the publish stage is still allowed to run. */
  private assertCredentialLifetime(credential: RunnerGitHubCredential): void {
    const requiredUntil = this.now().getTime() + this.publishTimeoutMs() + CREDENTIAL_EXPIRY_MARGIN_MS;
    if (!(Date.parse(credential.expires_at) > requiredUntil)) {
      throw new PermanentRunnerError("Runner GitHub credential expires before the publish stage could finish");
    }
  }

  private publishTimeoutMs(): number {
    return this.options.stageTimeoutsMs?.publish ?? DEFAULT_STAGE_TIMEOUT_MS.publish;
  }

  private async verifyQuarantine(context: RunContext, verifiedDirectory: string): Promise<RunResult> {
    const quarantine = join(context.root, QUARANTINE_DIRECTORY);
    await rm(verifiedDirectory, { recursive: true, force: true });
    await mkdir(verifiedDirectory, { mode: 0o700 });
    const limits = this.options.limits;
    const names = (await readdir(quarantine)).filter((name) => name !== INGEST_REPORT_FILE);
    if (names.length > limits.maxArtifactFiles + 2) throw new PermanentRunnerError("Quarantine holds too many files");
    for (const name of names) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(name)) throw new PermanentRunnerError("Quarantine holds an unexpected name");
      const cap = name === BRANCH_BUNDLE_FILE ? limits.maxBundleBytes : limits.maxArtifactBytes;
      const bytes = await readBounded(join(quarantine, name), cap);
      await writeFile(join(verifiedDirectory, name), bytes, { flag: "wx", mode: 0o600 });
    }
    return verifyRunArtifactDirectory(verifiedDirectory, context.runId, this.artifactLimits());
  }

  /**
   * The per-file ceiling is the bundle cap, because the bundle is the largest artifact. Every other
   * file was already bounded by maxArtifactBytes when it was copied into the verified directory.
   */
  private artifactLimits() {
    const limits = this.options.limits;
    return {
      maxResultBytes: 256 * 1024,
      maxManifestBytes: 256 * 1024,
      maxArtifactBytes: limits.maxBundleBytes,
      maxArtifactCount: limits.maxArtifactFiles,
      maxTotalBytes: limits.maxArtifactBytes + limits.maxBundleBytes,
    };
  }

  private async writeBlockedResult(context: RunContext, failureCode: string, reason: string | undefined): Promise<RunResult> {
    return this.writeTerminalResult(context, "blocked", {
      failure_code: failureCode,
      message: reason === undefined ? `Runner output was rejected (${failureCode})` : `Runner output was rejected (${failureCode}: ${reason})`,
    });
  }

  /** Writes the denial record and a manifest that lists it, then a result that refers to the manifest, and verifies the directory as the controller will. */
  private async writeTerminalResult(context: RunContext, status: "blocked" | "failed", artifacts: Record<string, string>): Promise<RunResult> {
    // A commit that failed part way leaves files behind. They are not a result, so they go before the terminal files are written.
    await clearArtifactDirectory(context.artifactDirectory);
    const denials = renderEgressDenials(context.stageLogs);
    await writeFile(join(context.artifactDirectory, EGRESS_DENIAL_ARTIFACT), denials.bytes, { flag: "wx", mode: 0o400 });
    const manifest = `${JSON.stringify({ schema_version: 1, artifacts: { [EGRESS_DENIAL_ARTIFACT]: digestOf(denials.bytes) } })}\n`;
    const sha256 = createHash("sha256").update(manifest).digest("hex");
    const file = `manifest.${sha256}.json`;
    const result = {
      schema_version: 1 as const,
      run_id: context.runId,
      status,
      finished_at: this.now().toISOString(),
      artifacts,
      manifest: { file, sha256 },
      egress_denied_count: denials.count,
    };
    await writeFile(join(context.artifactDirectory, file), manifest, { flag: "wx", mode: 0o400 });
    await writeFile(join(context.artifactDirectory, "result.json"), `${JSON.stringify(result)}\n`, { flag: "wx", mode: 0o400 });
    return verifyRunArtifactDirectory(context.artifactDirectory, context.runId, this.artifactLimits());
  }

  /**
   * Runs one stage container to completion. Its stderr tail is returned only for stages that
   * never receive a secret; the secret-bearing stages report exit codes and nothing else.
   */
  private async runStage(
    context: RunContext,
    spec: StageSpec,
  ): Promise<{ exitCode: number; timedOut: boolean; stderrTail: string; outcome: string; knowledge: string }> {
    if (await this.options.emergencyStopRequested?.(spec.stage) === true) throw new EmergencyStopError(spec.stage);
    await this.recordProgress(context, spec.stage);
    const name = context.names.stageContainer(spec.stage);
    const memory = this.options.limits.memory;
    const argv = [
      "run",
      "--name", name,
      "--label", `${RUN_ID_LABEL}=${context.resourceId}`,
      "--label", `${STAGE_LABEL}=${spec.stage}`,
      "--init",
      "--read-only",
      "--cap-drop", "ALL",
      ...(spec.capabilities ?? []).flatMap((capability) => ["--cap-add", capability]),
      "--security-opt", "no-new-privileges",
      "--cpus", String(this.options.limits.cpus),
      "--memory", memory,
      "--memory-swap", memory,
      "--pids-limit", String(this.options.limits.pidsLimit),
      "--ulimit", NOFILE_LIMIT,
      "--network", spec.network,
      "--user", spec.user,
      ...spec.tmpfs.flatMap((mount) => ["--tmpfs", mount]),
      ...spec.mounts.flatMap((mount) => ["--mount", mount]),
      ...spec.volumesFrom.flatMap((holder) => ["--volumes-from", holder]),
      ...Object.entries(spec.environment).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      ...(spec.stdin === undefined ? [] : ["-i"]),
      ...(spec.entrypoint === undefined ? [] : ["--entrypoint", spec.entrypoint]),
      this.options.image,
      ...spec.arguments,
    ];
    this.assertNoSecretInArguments(argv, context);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.docker(["kill", name]);
    }, spec.timeoutMs);
    let exited: CommandResult;
    try {
      exited = await this.commandRunner.run({
        command: this.options.runtime,
        argv0: this.options.runtimeArgv0,
        arguments: argv,
        environment: this.dockerEnvironment(),
        ...(spec.stdin === undefined ? {} : { input: spec.stdin }),
      });
    } finally {
      clearTimeout(timer);
    }
    if (/no such (?:object|container)/iu.test(exited.stderr)) throw new RunnerVanishedError(spec.stage);

    const limits = await this.captureAndRemove(name, spec.stage, exited.exitCode, timedOut);
    context.stages[spec.stage] = limits;
    const stderrTail = spec.stdin === undefined ? sanitizeTail(exited.stderr) : "";
    // Only the publish stage's stdout is read, and only its refusal code and HTTP status are kept.
    const outcome = spec.stage === "publish" ? publishOutcome(exited.stdout) : "";
    const knowledge = spec.stage === "publish" ? publishKnowledgeOutcome(exited.stdout) : "";
    return { exitCode: exited.exitCode, timedOut, stderrTail, outcome, knowledge };
  }

  /** Progress is for status only, so a failed write is a warning and never changes the run outcome. */
  private async recordProgress(context: RunContext, stage: RunStage): Promise<void> {
    try {
      await writeRunProgress(context.root, { stage, started_at: this.now().toISOString() });
    } catch (error: unknown) {
      (this.options.warn ?? warnOnStderr)(`Run progress for run ${context.runId} could not be written: ${this.causeOf(error, context)}`);
    }
  }

  /** Reads the effective HostConfig before removal. Config.Env is never read or stored. */
  private async captureAndRemove(name: string, stage: string, exitCode: number, timedOut: boolean): Promise<StageLimits> {
    const hostConfig = await this.docker(["inspect", "--format", "{{json .HostConfig}}", name]);
    if (hostConfig.exitCode !== 0) {
      if (/no such (?:object|container)/iu.test(hostConfig.stderr)) throw new RunnerVanishedError(stage);
      throw new Error(`Failed to inspect the ${stage} stage`);
    }
    const state = await this.docker(["inspect", "--format", "{{json .State}}", name]);
    if (state.exitCode !== 0) throw new Error(`Failed to inspect the ${stage} stage state`);
    await this.docker(["rm", "-f", name]);
    const parsed = JSON.parse(hostConfig.stdout) as Record<string, unknown>;
    const stateParsed = JSON.parse(state.stdout) as { OOMKilled?: unknown };
    return {
      exit_code: exitCode,
      timed_out: timedOut,
      oom_killed: stateParsed.OOMKilled === true,
      host_config: pick(parsed, [
        "Memory", "MemorySwap", "NanoCpus", "PidsLimit", "ReadonlyRootfs", "CapDrop", "CapAdd",
        "SecurityOpt", "Tmpfs", "Ulimits", "NetworkMode", "Init",
      ]),
    };
  }

  private async withProxy<T>(context: RunContext, stage: RunStage, domains: readonly string[], action: (proxyUrl: string) => Promise<T>): Promise<T> {
    const started = await this.egress.startProxy(context.resourceId, stage, domains);
    try {
      return await action(started.proxyUrl);
    } finally {
      // Reading the log never changes the stage's outcome: a failed or capped read is recorded as its status.
      context.stageLogs.push(await this.readStageLog(context, stage));
      await this.egress.stopProxy(context.resourceId);
    }
  }

  private async readStageLog(context: RunContext, stage: RunStage): Promise<StageLog> {
    try {
      const log = await this.egress.readAccessLog(context.resourceId);
      return parseStageLog(stage, log.stdout, log.exitCode);
    } catch {
      return unavailableStageLog(stage);
    }
  }

  /**
   * Writes the denial record into the verified directory and a manifest that lists it, replacing any earlier
   * record, then verifies the directory against the limits. The record is always the parent's: the reserved
   * name is refused before this runs, so an earlier copy can only be one this method wrote.
   */
  private async recordDenials(context: RunContext, verifiedDirectory: string): Promise<void> {
    const reference = await readReferencedManifest(verifiedDirectory);
    for (const name of context.resultPatch.dropFiles) {
      await rm(join(verifiedDirectory, name), { force: true });
      delete reference.manifest.artifacts[name];
    }
    const resultArtifacts = { ...(reference.result.artifacts as Record<string, string>) };
    for (const key of context.resultPatch.remove) delete resultArtifacts[key];
    Object.assign(resultArtifacts, context.resultPatch.set);
    const record = renderEgressDenials(context.stageLogs);
    await rm(join(verifiedDirectory, EGRESS_DENIAL_ARTIFACT), { force: true });
    await writeFile(join(verifiedDirectory, EGRESS_DENIAL_ARTIFACT), record.bytes, { flag: "wx", mode: 0o600 });
    const artifacts = { ...reference.manifest.artifacts, [EGRESS_DENIAL_ARTIFACT]: digestOf(record.bytes) };
    const manifestBytes = `${JSON.stringify({ schema_version: 1, artifacts })}\n`;
    const sha256 = createHash("sha256").update(manifestBytes).digest("hex");
    const file = `manifest.${sha256}.json`;
    if (file !== reference.manifestFile) {
      await writeFile(join(verifiedDirectory, file), manifestBytes, { flag: "wx", mode: 0o600 });
      await rm(join(verifiedDirectory, reference.manifestFile), { force: true });
    }
    // The agent's own path match is never kept: only ingest's, or none, which the controller reads as high.
    const { risk_path_matches: _agentClaim, ...result } = reference.result;
    await writeFile(
      reference.resultPath,
      `${JSON.stringify({
        ...result,
        artifacts: resultArtifacts,
        manifest: { file, sha256 },
        egress_denied_count: record.count,
        ...(context.riskPathMatches === undefined ? {} : { risk_path_matches: context.riskPathMatches }),
      })}\n`,
    );
    await verifyRunArtifactDirectory(verifiedDirectory, context.runId, this.artifactLimits());
  }

  private async createVolume(name: string, size: string, uid: number, gid: number, mode: string, resourceId: string): Promise<void> {
    const created = await this.docker([
      "volume", "create",
      "--label", `${RUN_ID_LABEL}=${resourceId}`,
      "--driver", "local",
      "--opt", "type=tmpfs",
      "--opt", "device=tmpfs",
      "--opt", `o=size=${size},uid=${uid},gid=${gid},mode=${mode}`,
      name,
    ]);
    if (created.exitCode !== 0) throw new Error(`Failed to create run volume ${name}`);
  }

  /**
   * Each shared tmpfs volume is held by one idle container for the whole run. A stage that mounts
   * the volume directly does not reliably share the tmpfs with the other stages, so every stage
   * attaches through --volumes-from the holder. The holder runs no work, has no network, and is
   * removed with the rest of the run.
   */
  private async startHolders(context: RunContext): Promise<void> {
    await this.startHolder(context, context.names.workspaceHolder, context.names.workspaceVolume, CONTAINER_WORKSPACE);
    await this.startHolder(context, context.names.outputHolder, context.names.outputVolume, CONTAINER_OUTPUT);
  }

  private async startHolder(context: RunContext, name: string, volume: string, target: string): Promise<void> {
    const limits = this.options.limits;
    const started = await this.docker([
      "run", "-d",
      "--name", name,
      "--label", `${RUN_ID_LABEL}=${context.resourceId}`,
      "--label", `${STAGE_LABEL}=holder`,
      "--init",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--cpus", HOLDER_LIMITS.cpus,
      "--memory", HOLDER_LIMITS.memory,
      "--memory-swap", HOLDER_LIMITS.memory,
      "--pids-limit", String(HOLDER_LIMITS.pidsLimit),
      "--network", "none",
      "--user", `${COORDINATOR_UID}:${COORDINATOR_UID}`,
      "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=${limits.tmpSize}`,
      "--mount", volumeMount(volume, target),
      "--entrypoint", "/bin/sleep",
      this.options.image,
      "infinity",
    ]);
    if (started.exitCode !== 0) throw new Error(`Failed to start the run volume holder for ${target}`);
  }

  private async removeRunContainers(resourceId: string): Promise<void> {
    const listed = await this.docker(["ps", "-aq", "--filter", `label=${RUN_ID_LABEL}=${resourceId}`]);
    const ids = listed.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    if (ids.length > 0) await this.docker(["rm", "-f", ...ids]);
  }

  private async writeLimits(context: RunContext, leftovers: RunLeftovers | undefined, outcome: string): Promise<void> {
    const limits = this.options.limits;
    const record = {
      schema_version: 1,
      run_id: context.runId,
      base_sha: context.baseSha,
      branch: context.branch,
      started_at: context.startedAt,
      outcome,
      effective: {
        cpus: limits.cpus,
        memory: limits.memory,
        memory_swap: limits.memory,
        pids_limit: limits.pidsLimit,
        workspace_size: limits.workspaceSize,
        tmp_size: limits.tmpSize,
        output_size: limits.outputSize,
        max_artifact_bytes: limits.maxArtifactBytes,
        max_bundle_bytes: limits.maxBundleBytes,
        max_artifact_files: limits.maxArtifactFiles,
        ingest_timeout_seconds: limits.ingestTimeoutSeconds,
        max_wall_clock_seconds: context.maxWallClockSeconds,
        grace_seconds: limits.graceSeconds ?? DEFAULT_GRACE_SECONDS,
      },
      stages: context.stages,
      teardown: leftovers ?? null,
    };
    await writeFile(join(context.root, LIMITS_FILE), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }

  private async readRequest(requestPath: string): Promise<RunRequest> {
    if (!isAbsolute(requestPath)) throw new Error("Run request path must be absolute");
    let value: unknown;
    try {
      value = JSON.parse(await readFile(requestPath, "utf8")) as unknown;
    } catch {
      throw new Error("Run request is not readable JSON");
    }
    const validation = validateRunRequest(value);
    if (!validation.ok) throw new Error(`Invalid run request: ${validation.errors.join("; ")}`);
    const request = validation.value;
    const artifactDirectory = resolve(request.workspace.artifact_dir);
    if (resolve(requestPath) !== join(artifactDirectory, REQUEST_FILE)) {
      throw new Error("Run request must be inside its artifact directory");
    }
    if (resolve(this.options.artifactRoot, request.run_id) !== artifactDirectory) {
      throw new Error("Run request artifact directory does not match its run id");
    }
    if (request.workspace.working_dir === undefined || !isAbsolute(request.workspace.working_dir)) {
      throw new Error("Run request working directory must be the absolute prepared directory");
    }
    if (resolve(request.workspace.working_dir) === artifactDirectory) {
      throw new Error("Prepared directory and artifact directory must differ");
    }
    return request;
  }

  private assertNoSecretInArguments(argv: readonly string[], context: RunContext): void {
    for (const secret of [...this.secrets, ...context.secrets]) {
      if (argv.some((argument) => argument.includes(secret))) throw new Error("Secret value must not appear in container arguments");
    }
  }

  private dockerEnvironment(): Readonly<Record<string, string>> {
    return dockerHostEnvironment(this.environment);
  }

  private dockerOptions() {
    return {
      commandRunner: this.commandRunner,
      runtime: this.options.runtime,
      runtimeArgv0: this.options.runtimeArgv0,
      environment: this.environment,
    };
  }

  private docker(arguments_: readonly string[], input?: string): Promise<CommandResult> {
    return runDocker(this.dockerOptions(), arguments_, input);
  }
}

/**
 * A failure before the agent container starts spends nothing, and a later attempt can succeed, so
 * core may retry it. A missing runtime or a vanished container will fail the same way again.
 */
function isRetryableBeforeAgent(context: RunContext, error: unknown): boolean {
  if (context.agentStarted) return false;
  return !(error instanceof RuntimeUnavailableError)
    && !(error instanceof RunnerVanishedError)
    && !(error instanceof EmergencyStopError);
}

/** Keeps the parent process from ever returning a non-permanent error for a stage that failed. */
function asPermanent(error: unknown): Error {
  if (error instanceof PermanentRunnerError) return error;
  return new PermanentRunnerError(error instanceof Error ? error.message : "Runner pipeline failed");
}

function warnOnStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

function resourceRunIdFor(runId: string): string {
  return resourceRunId(runId);
}

function leftoverCount(leftovers: RunLeftovers): number {
  return leftovers.containers + leftovers.volumes + leftovers.networks;
}

const MIB = 1024 * 1024;
const MAX_CAUSE_LENGTH = 400;
/** An absolute path on the host. A slash inside a URL or after a word (a/b) is not the start of a path. */
const HOST_PATH = /(?<![\w:/.])\/[\w.@+-]+(?:\/[\w.@+-]*)*/g;

/**
 * Scratch for the ingest stage holds the copied bundle and the repository fetched from it, which
 * can be as large as the bundle again, plus the expanded branch objects.
 */
function ingestScratchSize(limits: StagedRunnerLimits): string {
  return `${Math.ceil((2 * limits.maxBundleBytes + limits.maxArtifactBytes) / MIB)}m`;
}

function bindMount(source: string, target: string, readonly: boolean): string {
  if (source.includes(",") || target.includes(",")) throw new Error("Docker bind mount paths must not contain commas");
  return `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`;
}

function volumeMount(source: string, target: string, readonly = false): string {
  return `type=volume,source=${source},target=${target}${readonly ? ",readonly" : ""}`;
}

function tmpMount(size: string): string {
  return `/tmp:rw,noexec,nosuid,nodev,size=${size}`;
}

function workflowHomeMount(size: string): string {
  return `${CONTAINER_WORKFLOW_HOME}:rw,nosuid,nodev,size=${size},uid=${WORKFLOW_UID},gid=${WORKFLOW_UID},mode=0700`;
}

function proxyEnvironment(proxyUrl: string): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1",
    no_proxy: "localhost,127.0.0.1",
  };
}

/** One JSON line with the schema marker. It is written to stdin and never placed in argv or env. */
function envelopeLine(fields: Record<string, string>): string {
  return `${JSON.stringify({ schema: ENVELOPE_SCHEMA, ...fields })}\n`;
}

function blockedCodeFor(agent: { exitCode: number; timedOut: boolean }): string {
  if (agent.timedOut) return "runner_timeout";
  if (agent.exitCode !== 0) return "runner_failed";
  return "ingest_rejected";
}

function pick(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => key in record).map((key) => [key, record[key]]));
}

async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

interface IngestReport {
  verdict: "accept" | "reject";
  tip?: string;
  reason?: string;
  knowledge?: {
    touched_paths: string[];
    proposal?: { verdict: "accept" | "reject"; tip?: string; reason?: string; files: Array<{ path: string; added_lines: number }> };
  };
  /** Undefined when ingest wrote no match field; the controller then treats the paths as high, never as no match. */
  riskPathMatches?: string[];
}

async function readIngestReport(quarantine: string, highRiskPaths: readonly string[]): Promise<IngestReport | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readBounded(join(quarantine, INGEST_REPORT_FILE), 256 * 1024);
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  if (value.verdict !== "accept" && value.verdict !== "reject") throw new PermanentRunnerError("Ingest report has an invalid verdict");
  const tip = typeof value.tip === "string" && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value.tip) ? value.tip : undefined;
  const reasons = Array.isArray(value.reasons) ? value.reasons.filter((reason): reason is string => typeof reason === "string") : [];
  const reason = reasons.length > 0 ? sanitizeReason(reasons[0]!) : undefined;
  const knowledge = readKnowledgeReport(value.knowledge);
  // Only rules this run handed to ingest (or the always-high ones) can come back, each once.
  const allowed = new Set([...ALWAYS_HIGH_RISK_PATHS, ...highRiskPaths]);
  const matches = value.risk_path_matches;
  if (matches !== undefined && (!Array.isArray(matches) || !matches.every((rule) => typeof rule === "string" && allowed.has(rule)) || new Set(matches).size !== matches.length)) {
    throw new PermanentRunnerError("Ingest report has invalid risk path matches");
  }
  return {
    verdict: value.verdict,
    ...(tip === undefined ? {} : { tip }),
    ...(reason === undefined ? {} : { reason }),
    ...(matches === undefined ? {} : { riskPathMatches: matches as string[] }),
    ...(knowledge === undefined ? {} : { knowledge }),
  };
}

/**
 * Ingest's knowledge findings, re-checked here: only knowledge-file paths, bounded counts, and a full commit id reach
 * the result. Anything malformed is dropped, which leaves no knowledge branch and no marked work pull request.
 */
function readKnowledgeReport(value: unknown): IngestReport["knowledge"] {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const isPath = (path: unknown): path is string => typeof path === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}\.md$/.test(path) && !path.includes("/.");
  const touched = Array.isArray(record.touched_paths) ? record.touched_paths.filter(isPath) : [];
  const proposalValue = record.proposal as Record<string, unknown> | undefined;
  let proposal: NonNullable<IngestReport["knowledge"]>["proposal"];
  if (typeof proposalValue === "object" && proposalValue !== null && (proposalValue.verdict === "accept" || proposalValue.verdict === "reject")) {
    const tip = typeof proposalValue.tip === "string" && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(proposalValue.tip) ? proposalValue.tip : undefined;
    const reasons = Array.isArray(proposalValue.reasons) ? proposalValue.reasons.filter((reason): reason is string => typeof reason === "string") : [];
    const reason = reasons.length > 0 ? sanitizeReason(reasons[0]!) : undefined;
    const files = Array.isArray(proposalValue.files)
      ? proposalValue.files.flatMap((file: unknown) => {
        const entry = file as Record<string, unknown> | null;
        return entry !== null && isPath(entry.path) && Number.isSafeInteger(entry.added_lines) && (entry.added_lines as number) >= 0
          ? [{ path: entry.path, added_lines: entry.added_lines as number }]
          : [];
      }).slice(0, 20)
      : [];
    proposal = { verdict: proposalValue.verdict, ...(tip === undefined ? {} : { tip }), ...(reason === undefined ? {} : { reason }), files };
  }
  return { touched_paths: touched, ...(proposal === undefined ? {} : { proposal }) };
}

/** Ingest flags for the request's knowledge settings: the paths always, the proposal limits only when enabled. */
function knowledgeIngestArguments(context: RunContext): string[] {
  const knowledge = context.knowledge;
  if (knowledge === undefined) return [];
  return [
    ...knowledge.paths.flatMap((pattern) => ["--knowledge-path", pattern]),
    ...(knowledge.enabled ? [
      "--knowledge-branch", knowledgeBranchFor(context.branch),
      "--knowledge-max-added-lines", String(knowledge.max_added_lines),
      "--knowledge-max-bytes", String(knowledge.max_bytes),
    ] : []),
  ];
}

/** "published", a refusal code, or "" from the knowledge part of the publish stage's one-line JSON. */
function publishKnowledgeOutcome(stdout: string): string {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    const knowledge = (JSON.parse(line) as Record<string, unknown>).knowledge as Record<string, unknown> | undefined;
    if (knowledge?.status === "published") return "published";
    return knowledge?.status === "refused" && typeof knowledge.code === "string" && /^[a-z-]{1,40}$/.test(knowledge.code) ? knowledge.code : "";
  } catch {
    return "";
  }
}

/** `code=<refusal code> http_status=<n>` from the publish stage's one-line JSON, or "" when it has none. */
function publishOutcome(stdout: string): string {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    const parts: string[] = [];
    if (value.status === "refused" && typeof value.code === "string" && /^[a-z-]{1,40}$/.test(value.code)) {
      parts.push(`code=${value.code}`);
    }
    const status = value.http_status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
      parts.push(`http_status=${status}`);
    }
    return parts.join(" ");
  } catch {
    return "";
  }
}

/** The last line of a non-secret stage's stderr, trimmed to a safe length for an error message. */
function sanitizeTail(stderr: string): string {
  const lastLine = stderr.trim().split("\n").at(-1) ?? "";
  return lastLine.replace(/[^\x20-\x7e]/g, "").slice(0, 200);
}

/** Reasons name untrusted file names; only a short, safe token is kept for the operator. */
function sanitizeReason(reason: string): string | undefined {
  const safe = reason.replace(/[^A-Za-z0-9:._/-]/g, "").slice(0, 80);
  return safe.length === 0 ? undefined : safe;
}

/** The verified result and its manifest, read with the size caps the host applies to quarantine files. */
interface ReferencedManifest {
  resultPath: string;
  result: Record<string, unknown>;
  manifestFile: string;
  manifest: { artifacts: Record<string, string> };
}

async function readReferencedManifest(verifiedDirectory: string): Promise<ReferencedManifest> {
  const resultPath = join(verifiedDirectory, "result.json");
  const result = JSON.parse((await readBounded(resultPath, 256 * 1024)).toString("utf8")) as Record<string, unknown>;
  const reference = result.manifest as { file: string };
  const manifest = JSON.parse((await readBounded(join(verifiedDirectory, reference.file), 256 * 1024)).toString("utf8")) as {
    artifacts: Record<string, string>;
  };
  return { resultPath, result, manifestFile: reference.file, manifest };
}

/**
 * The agent's manifest must not list the reserved name. Checked before the parent writes its own record, so
 * a name listed here can only have come from the agent.
 */
async function assertNoReservedName(verifiedDirectory: string): Promise<void> {
  const { manifest } = await readReferencedManifest(verifiedDirectory);
  if (Object.hasOwn(manifest.artifacts, EGRESS_DENIAL_ARTIFACT)) {
    throw new PermanentRunnerError(`Agent output uses the reserved artifact name ${EGRESS_DENIAL_ARTIFACT}`);
  }
}

/** Removes everything in an artifact directory except the request, which the controller wrote before the run. */
async function clearArtifactDirectory(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    if (name !== REQUEST_FILE) await rm(join(directory, name), { recursive: true, force: true });
  }
}

/** Copies verified files into the run's artifact directory, read-only, without overwriting. */
async function commitVerified(verifiedDirectory: string, artifactDirectory: string): Promise<void> {
  for (const name of await readdir(verifiedDirectory)) {
    const target = join(artifactDirectory, name);
    await copyFile(join(verifiedDirectory, name), target, constants.COPYFILE_EXCL);
    await chmod(target, 0o400);
  }
}

async function removeTransientDirectories(root: string): Promise<void> {
  for (const name of [PREPARED_INPUT_DIRECTORY, QUARANTINE_DIRECTORY, PUBLISH_DIRECTORY, VERIFIED_DIRECTORY]) {
    await rm(join(root, name), { recursive: true, force: true });
  }
}

async function writeContainerRequest(preparedDirectory: string, request: RunRequest): Promise<void> {
  // The container sees its own paths. The host paths in the request never enter a container.
  const containerRequest: RunRequest = {
    ...request,
    workspace: {
      branch: request.workspace.branch,
      working_dir: CONTAINER_REPO,
      artifact_dir: CONTAINER_OUTPUT,
    },
  };
  await writeFile(join(preparedDirectory, PREPARED_INPUT_DIRECTORY, REQUEST_FILE), `${JSON.stringify(containerRequest)}\n`, {
    flag: "w",
    mode: 0o644,
  });
}

