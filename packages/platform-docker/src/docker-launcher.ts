import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, readdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { validateRunRequest, type RunRequest } from "@aidd-autopilot/contracts";
import { verifyRunArtifactDirectory } from "../../core/src/file-run-artifacts.js";
import type { LaunchedRun, RunnerLauncher } from "../../core/src/ports.js";

const NETWORK_NAME = "aidd-autopilot-egress";
const PROXY_URL = "http://aidd-autopilot-proxy:3128";
const RUN_ID_LABEL = "dev.aidd-autopilot.run-id";
const ARTIFACT_PATH_LABEL = "dev.aidd-autopilot.artifact-path";
const CONTAINER_REQUEST_PATH = "/run/aidd-input/request.json";
const CONTAINER_ARTIFACT_PATH = "/run/aidd-output";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandInvocation {
  command: string;
  arguments: readonly string[];
  environment?: Readonly<Record<string, string>>;
  workingDirectory?: string;
}

export interface CommandRunner {
  run(invocation: CommandInvocation): Promise<CommandResult>;
}

export interface EgressBinding {
  ensure(): Promise<void>;
}

export interface DockerRunnerLauncherOptions {
  image: string;
  targetWorkDirectory: string;
  commandRunner?: CommandRunner;
  egressProxy: EgressBinding;
  egressMode?: "allowlist" | "open";
  shadowMode?: boolean;
  environment?: NodeJS.ProcessEnv;
  runtime?: string;
  memory?: string;
  pidsLimit?: number;
  runnerGitHubCredential?: string;
  runnerModelCredential?: string;
  modelCredentialEnvironmentName?: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY";
  branchBroker?: BranchBroker;
}

export interface BranchBroker {
  publish(request: RunRequest, result: import("@aidd-autopilot/contracts").RunResult): Promise<void>;
}

interface ActiveRun {
  containerId: string;
  artifactDirectory: string;
}

export class DockerRunnerLauncher implements RunnerLauncher {
  private readonly commandRunner: CommandRunner;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly runtime: string;
  private readonly memory: string;
  private readonly pidsLimit: number;
  private readonly runnerGitHubCredential: string;
  private readonly runnerModelCredential: string;
  private readonly modelCredentialEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY";
  private readonly branchBroker: BranchBroker | undefined;
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(private readonly options: DockerRunnerLauncherOptions) {
    if (!isAbsolute(options.targetWorkDirectory)) throw new Error("Target work directory must be absolute");
    this.commandRunner = options.commandRunner ?? new ExecFileCommandRunner();
    this.environment = options.environment ?? process.env;
    this.runtime = options.runtime ?? "docker";
    this.memory = options.memory ?? "4g";
    this.pidsLimit = options.pidsLimit ?? 512;
    this.runnerGitHubCredential = options.runnerGitHubCredential ?? "AIDD_RUNNER_GITHUB_TOKEN";
    this.runnerModelCredential = options.runnerModelCredential ?? "AIDD_RUNNER_MODEL_TOKEN";
    this.modelCredentialEnvironmentName = options.modelCredentialEnvironmentName ?? "CLAUDE_CODE_OAUTH_TOKEN";
    const brokerToken = this.environment[this.runnerGitHubCredential];
    this.branchBroker = options.shadowMode === true
      ? undefined
      : options.branchBroker ?? (brokerToken === undefined ? undefined : new GitBranchBroker({ token: brokerToken, environment: this.environment }));
  }

  async launch(requestPath: string): Promise<LaunchedRun> {
    const request = await this.readRequest(requestPath);
    if (this.activeRuns.has(request.run_id)) throw new Error(`Runner is already active: ${request.run_id}`);
    const childEnvironment = this.dockerEnvironment();
    const egressMode = this.options.egressMode ?? "allowlist";
    const shadowMode = this.options.shadowMode ?? false;
    if (egressMode === "allowlist") await this.options.egressProxy.ensure();

    const artifactDirectory = resolve(request.workspace.artifact_dir);
    const workDirectory = resolve(this.options.targetWorkDirectory);
    const containerName = containerNameFor(request.run_id);
    const arguments_ = [
      "run",
      "-d",
      "--name",
      containerName,
      "--label",
      `${RUN_ID_LABEL}=${request.run_id}`,
      "--label",
      `${ARTIFACT_PATH_LABEL}=${artifactDirectory}`,
      "--user",
      "0:0",
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "ALL",
      "--memory",
      this.memory,
      "--pids-limit",
      String(this.pidsLimit),
      ...(egressMode === "allowlist" ? ["--network", NETWORK_NAME] : []),
      "-e",
      this.modelCredentialEnvironmentName,
      "-e",
      "AIDD_RUNNER_ARTIFACT_DIR",
      "-e",
      "AIDD_RUNNER_WORKFLOW_UID",
      "-e",
      "AIDD_RUNNER_WORKFLOW_GID",
      ...(shadowMode ? ["-e", "AIDD_AUTOPILOT_SHADOW"] : []),
      ...(egressMode === "allowlist" ? [
        "-e",
        `HTTP_PROXY=${PROXY_URL}`,
        "-e",
        `HTTPS_PROXY=${PROXY_URL}`,
        "-e",
        "NO_PROXY=localhost,127.0.0.1",
      ] : []),
      "--tmpfs",
      `${CONTAINER_ARTIFACT_PATH}:rw,noexec,nosuid,nodev,mode=0700,uid=0,gid=0`,
      "--mount",
      bindMount(resolve(requestPath), CONTAINER_REQUEST_PATH, true),
      "--mount",
      bindMount(workDirectory, workDirectory),
      this.options.image,
      "--request",
      CONTAINER_REQUEST_PATH,
    ];
    const result = await this.commandRunner.run({
      command: this.runtime,
      arguments: arguments_,
      environment: childEnvironment,
    });
    if (result.exitCode !== 0 || result.stdout.trim().length === 0) {
      throw new Error("Docker failed to launch the runner");
    }
    this.activeRuns.set(request.run_id, {
      containerId: result.stdout.trim(),
      artifactDirectory,
    });
    return { run_id: request.run_id };
  }

  async collect(run: LaunchedRun): Promise<unknown> {
    const active = this.activeRuns.get(run.run_id) ?? await this.recoverActiveRun(run.run_id);
    if (active === undefined) throw new Error(`Runner is not recoverable: ${run.run_id}`);
    this.activeRuns.set(run.run_id, active);
    const waited = await this.commandRunner.run({
      command: this.runtime,
      arguments: ["wait", active.containerId],
      environment: dockerHostEnvironment(this.environment),
    });
    if (waited.exitCode !== 0) throw new Error(`Failed to wait for the runner: ${run.run_id}`);
    const runnerStatus = waited.stdout.trim();
    if (!/^[0-9]+$/.test(runnerStatus)) throw new Error(`Runner returned an invalid process status: ${run.run_id}`);
    if (runnerStatus !== "0") throw new Error(`Runner exited with nonzero status ${runnerStatus}: ${run.run_id}`);
    if (!await pathExists(join(active.artifactDirectory, "result.json"))) {
      await this.collectArtifacts(active, run.run_id);
    }
    let verified;
    try { verified = await verifyRunArtifactDirectory(active.artifactDirectory, run.run_id); }
    catch { throw new Error(`Runner exited without a readable result: ${run.run_id}`); }
    const request = await this.readRequest(join(active.artifactDirectory, "request.json"));
    if (this.branchBroker === undefined && !(this.options.shadowMode ?? false)) throw new Error("Runner branch broker is unavailable");
    await this.branchBroker?.publish(request, verified);
    return verified;
  }

  async cleanup(run: LaunchedRun): Promise<void> {
    const active = this.activeRuns.get(run.run_id) ?? await this.recoverActiveRun(run.run_id, true);
    if (active === undefined) return;
    const removed = await this.commandRunner.run({
      command: this.runtime,
      arguments: ["rm", "-f", active.containerId],
      environment: dockerHostEnvironment(this.environment),
    });
    if (removed.exitCode !== 0 && !isMissingContainer(removed.stderr)) {
      throw new Error(`Failed to clean up the runner: ${run.run_id}`);
    }
    this.activeRuns.delete(run.run_id);
  }

  private async recoverActiveRun(runId: string, missingIsComplete = false): Promise<ActiveRun | undefined> {
    const containerId = containerNameFor(runId);
    const inspected = await this.commandRunner.run({
      command: this.runtime,
      arguments: [
        "inspect",
        "--format",
        `{{println (index .Config.Labels "${RUN_ID_LABEL}")}}{{println (index .Config.Labels "${ARTIFACT_PATH_LABEL}")}}`,
        containerId,
      ],
      environment: dockerHostEnvironment(this.environment),
    });
    if (inspected.exitCode !== 0 && missingIsComplete && isMissingContainer(inspected.stderr)) return undefined;
    const [recordedRunId, artifactDirectory] = inspected.stdout.trim().split("\n");
    if (
      inspected.exitCode !== 0
      || recordedRunId !== runId
      || artifactDirectory === undefined
      || !isAbsolute(artifactDirectory)
    ) {
      throw new Error(`Runner is not recoverable: ${runId}`);
    }
    return { containerId, artifactDirectory };
  }

  private async readRequest(requestPath: string): Promise<RunRequest> {
    if (!isAbsolute(requestPath)) throw new Error("Run request path must be absolute");
    let untrusted: unknown;
    try {
      untrusted = JSON.parse(await readFile(requestPath, "utf8")) as unknown;
    } catch {
      throw new Error("Run request is not readable JSON");
    }
    const validation = validateRunRequest(untrusted);
    if (!validation.ok) throw new Error(`Invalid run request: ${validation.errors.join("; ")}`);
    const request = validation.value;
    if (!pathIsWithin(resolve(request.workspace.artifact_dir), resolve(requestPath))) {
      throw new Error("Run request must be inside its artifact directory");
    }
    if (request.workspace.working_dir === undefined) {
      throw new Error("Run request working directory is required for Docker");
    }
    if (resolve(request.workspace.working_dir) !== resolve(this.options.targetWorkDirectory)) {
      throw new Error("Run request working directory does not match the configured target work directory");
    }
    if (pathsOverlap(resolve(request.workspace.artifact_dir), resolve(request.workspace.working_dir))) {
      throw new Error("Artifact and target work directories must not overlap");
    }
    return request;
  }

  private dockerEnvironment(): Readonly<Record<string, string>> {
    const githubToken = this.environment[this.runnerGitHubCredential];
    const modelToken = this.environment[this.runnerModelCredential];
    const shadowMode = this.options.shadowMode ?? false;
    if ((!shadowMode && (githubToken === undefined || githubToken.length === 0)) || modelToken === undefined || modelToken.length === 0) {
      throw new Error("Runner broker and model credentials are required");
    }
    const credentials: Record<string, string> = {
      [this.modelCredentialEnvironmentName]: modelToken,
      AIDD_RUNNER_ARTIFACT_DIR: CONTAINER_ARTIFACT_PATH,
      AIDD_RUNNER_WORKFLOW_UID: "1000",
      AIDD_RUNNER_WORKFLOW_GID: "1000",
    };
    if (shadowMode) credentials.AIDD_AUTOPILOT_SHADOW = "1";
    return {
      ...dockerHostEnvironment(this.environment),
      ...credentials,
    };
  }

  private async collectArtifacts(active: ActiveRun, runId: string): Promise<void> {
    const staging = await mkdtemp(join(dirname(active.artifactDirectory), ".runner-output-"));
    try {
      const copied = await this.commandRunner.run({
        command: this.runtime,
        arguments: ["cp", `${active.containerId}:${CONTAINER_ARTIFACT_PATH}/.`, staging],
        environment: dockerHostEnvironment(this.environment),
      });
      if (copied.exitCode !== 0) throw new Error(`Failed to copy runner artifacts: ${runId}`);
      await verifyRunArtifactDirectory(staging, runId);
      const entries = await readdir(staging, { withFileTypes: true });
      const ordered = entries.sort((first, second) => Number(first.name === "result.json") - Number(second.name === "result.json"));
      for (const entry of ordered) {
        if (!entry.isFile()) throw new Error(`Invalid runner artifact entry: ${entry.name}`);
        const source = join(staging, entry.name);
        const target = join(active.artifactDirectory, entry.name);
        try { await copyFile(source, target, constants.COPYFILE_EXCL); }
        catch (error: unknown) {
          if (!isExistingFile(error) || !(await readFile(source)).equals(await readFile(target))) throw error;
        }
        await chmod(target, 0o400);
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

function isMissingContainer(stderr: string): boolean {
  return /no such (?:object|container)/iu.test(stderr);
}

export class ExecFileCommandRunner implements CommandRunner {
  run(invocation: CommandInvocation): Promise<CommandResult> {
    return new Promise((resolveResult) => {
      execFile(invocation.command, [...invocation.arguments], {
        env: invocation.environment === undefined ? undefined : { ...invocation.environment },
        cwd: invocation.workingDirectory,
        maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        resolveResult({
          exitCode: typeof error?.code === "number" ? error.code : error === null ? 0 : 1,
          stdout,
          stderr,
        });
      });
    });
  }
}

export class GitBranchBroker implements BranchBroker {
  private readonly commandRunner: CommandRunner;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(private readonly options: { token: string; commandRunner?: CommandRunner; environment?: NodeJS.ProcessEnv }) {
    if (options.token.length === 0) throw new Error("Broker GitHub credential is required");
    this.commandRunner = options.commandRunner ?? new ExecFileCommandRunner();
    this.environment = options.environment ?? process.env;
  }

  async publish(request: RunRequest, result: import("@aidd-autopilot/contracts").RunResult): Promise<void> {
    const cwd = request.workspace.working_dir;
    if (cwd === undefined || !isAbsolute(cwd)) throw new Error("Broker workspace must be absolute");
    const origin = (await this.git(cwd, ["remote", "get-url", "origin"])).stdout.trim();
    if (githubRepository(origin)?.toLowerCase() !== request.task.repository.toLowerCase()) {
      throw new Error("Broker workspace origin does not match requested repository");
    }
    const branch = (await this.git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    if (branch !== request.workspace.branch) throw new Error("Broker workspace branch does not match requested branch");
    if (result.status === "succeeded" && result.artifacts.branch !== request.workspace.branch) {
      throw new Error("Broker result branch does not match requested branch");
    }
    const status = (await this.git(cwd, ["status", "--porcelain"])).stdout.trim();
    if (result.status === "succeeded" && status.length > 0) throw new Error("Successful broker workspace must be clean");
    if (result.status !== "succeeded" && status.length > 0) {
      await this.writeRecoveryPatch(cwd, request);
    }
    const commit = (await this.git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    if (!/^[0-9a-f]{4,64}$/i.test(commit)) throw new Error("Broker workspace HEAD is invalid");
    const ref = `refs/heads/${request.workspace.branch}`;
    const brokerDirectory = await mkdtemp(join(dirname(resolve(request.workspace.artifact_dir)), ".branch-broker-"));
    const bundlePath = join(brokerDirectory, "workspace.bundle");
    const repositoryPath = join(brokerDirectory, "repository.git");
    try {
      // The untrusted workspace is only read while no credential is present. The
      // authenticated push runs from a fresh bare repository with no model-owned
      // hooks, filters, or config.
      await this.git(cwd, ["bundle", "create", bundlePath, ref]);
      await this.git(brokerDirectory, ["init", "--bare", repositoryPath]);
      await this.git(repositoryPath, ["fetch", "--no-tags", bundlePath, `${ref}:${ref}`]);
      await this.git(repositoryPath, ["push", `https://github.com/${request.task.repository}.git`, `${ref}:${ref}`], true);
    } finally {
      await rm(brokerDirectory, { recursive: true, force: true });
    }
  }

  private async writeRecoveryPatch(cwd: string, request: RunRequest): Promise<void> {
    const tracked = await this.git(cwd, ["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--"]);
    const untracked = await this.git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const patchParts = [tracked.stdout];
    for (const file of untracked.stdout.split("\0").filter((entry) => entry.length > 0)) {
      const path = resolve(cwd, file);
      if (!pathIsWithin(cwd, path)) throw new Error("Broker found an unsafe untracked path");
      const diff = await this.git(cwd, [
        "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", file,
      ], false, [0, 1]);
      patchParts.push(diff.stdout);
    }
    const patch = patchParts.join("");
    if (patch.length === 0) throw new Error("Broker could not preserve dirty workspace changes");
    const runDirectory = recoveryRunDirectory(request.run_id);
    const recoveryDirectory = join(dirname(resolve(request.workspace.artifact_dir)), "recovery", runDirectory);
    const patchPath = join(recoveryDirectory, "workspace.patch");
    await mkdir(recoveryDirectory, { recursive: true, mode: 0o700 });
    let handle;
    try {
      handle = await open(patchPath, "wx", 0o600);
      await handle.writeFile(patch, "utf8");
      await handle.sync();
    } catch (error: unknown) {
      if (!isExistingFile(error) || await readFile(patchPath, "utf8") !== patch) throw error;
    } finally {
      await handle?.close();
    }
    await chmod(patchPath, 0o400);
  }

  private async git(
    cwd: string,
    arguments_: string[],
    authenticate = false,
    acceptedExitCodes: readonly number[] = [0],
  ): Promise<CommandResult> {
    const environment: Record<string, string> = Object.fromEntries(["PATH", "TMPDIR"].flatMap((name) => {
      const value = this.environment[name];
      return value === undefined ? [] : [[name, value]];
    }));
    environment.GIT_CONFIG_NOSYSTEM = "1";
    environment.GIT_CONFIG_GLOBAL = "/dev/null";
    environment.GIT_CONFIG_COUNT = authenticate ? "5" : "4";
    environment.GIT_CONFIG_KEY_0 = "core.hooksPath";
    environment.GIT_CONFIG_VALUE_0 = "/dev/null";
    environment.GIT_CONFIG_KEY_1 = "core.fsmonitor";
    environment.GIT_CONFIG_VALUE_1 = "false";
    environment.GIT_CONFIG_KEY_2 = "commit.gpgSign";
    environment.GIT_CONFIG_VALUE_2 = "false";
    environment.GIT_CONFIG_KEY_3 = "protocol.file.allow";
    environment.GIT_CONFIG_VALUE_3 = "always";
    if (authenticate) {
      environment.GIT_TERMINAL_PROMPT = "0";
      environment.GIT_CONFIG_KEY_4 = "http.https://github.com/.extraheader";
      environment.GIT_CONFIG_VALUE_4 = `AUTHORIZATION: Basic ${Buffer.from(`x-access-token:${this.options.token}`).toString("base64")}`;
    }
    const result = await this.commandRunner.run({ command: "git", arguments: arguments_, environment, workingDirectory: cwd });
    if (!acceptedExitCodes.includes(result.exitCode)) throw new Error(`Runner branch broker git ${arguments_[0] ?? "command"} failed`);
    return result;
  }
}

function recoveryRunDirectory(runId: string): string {
  const safe = safeName(runId);
  return safe === runId ? safe : `${safe}-${createHash("sha256").update(runId).digest("hex").slice(0, 16)}`;
}

function githubRepository(remote: string): string | undefined {
  return /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(remote)?.[1];
}

export function dockerHostEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = [
    "PATH",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
  ];
  return Object.fromEntries(allowed.flatMap((name) => {
    const value = environment[name];
    return value === undefined ? [] : [[name, value]];
  }));
}

function bindMount(source: string, target: string, readonly = false): string {
  if (source.includes(",") || target.includes(",")) throw new Error("Docker bind mount paths must not contain commas");
  return `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`;
}

async function pathExists(path: string): Promise<boolean> {
  try { await readFile(path); return true; }
  catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function isExistingFile(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function safeName(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 100);
  if (safe.length === 0) throw new Error("Run id cannot form a Docker container name");
  return safe;
}

function containerNameFor(runId: string): string {
  const digest = createHash("sha256").update(runId).digest("hex").slice(0, 16);
  return `aidd-run-${safeName(runId).slice(0, 64)}-${digest}`;
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path.length > 0 && path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(path);
}

function pathsOverlap(first: string, second: string): boolean {
  return first === second || pathIsWithin(first, second) || pathIsWithin(second, first);
}
