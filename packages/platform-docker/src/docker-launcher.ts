import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { validateRunRequest, type RunRequest } from "@aidd-autopilot/contracts";
import type { LaunchedRun, RunnerLauncher } from "@aidd-autopilot/core";

const NETWORK_NAME = "aidd-autopilot-egress";
const PROXY_URL = "http://aidd-autopilot-proxy:3128";
const RUN_ID_LABEL = "dev.aidd-autopilot.run-id";
const RESULT_PATH_LABEL = "dev.aidd-autopilot.result-path";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandInvocation {
  command: string;
  arguments: readonly string[];
  environment?: Readonly<Record<string, string>>;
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
}

interface ActiveRun {
  containerId: string;
  resultPath: string;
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
    const resultPath = resolve(artifactDirectory, "result.json");
    const arguments_ = [
      "run",
      "-d",
      "--name",
      containerName,
      "--label",
      `${RUN_ID_LABEL}=${request.run_id}`,
      "--label",
      `${RESULT_PATH_LABEL}=${resultPath}`,
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "ALL",
      "--memory",
      this.memory,
      "--pids-limit",
      String(this.pidsLimit),
      ...(egressMode === "allowlist" ? ["--network", NETWORK_NAME] : []),
      ...(shadowMode ? [] : ["-e", "GH_TOKEN"]),
      "-e",
      this.modelCredentialEnvironmentName,
      ...(shadowMode ? ["-e", "AIDD_AUTOPILOT_SHADOW"] : []),
      ...(egressMode === "allowlist" ? [
        "-e",
        `HTTP_PROXY=${PROXY_URL}`,
        "-e",
        `HTTPS_PROXY=${PROXY_URL}`,
        "-e",
        "NO_PROXY=localhost,127.0.0.1",
      ] : []),
      "--mount",
      bindMount(artifactDirectory),
      "--mount",
      bindMount(workDirectory),
      this.options.image,
      "--request",
      resolve(requestPath),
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
      resultPath,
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
    try {
      return JSON.parse(await readFile(active.resultPath, "utf8")) as unknown;
    } catch {
      throw new Error(`Runner exited without a readable result: ${run.run_id}`);
    }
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
        `{{println (index .Config.Labels "${RUN_ID_LABEL}")}}{{println (index .Config.Labels "${RESULT_PATH_LABEL}")}}`,
        containerId,
      ],
      environment: dockerHostEnvironment(this.environment),
    });
    if (inspected.exitCode !== 0 && missingIsComplete && isMissingContainer(inspected.stderr)) return undefined;
    const [recordedRunId, resultPath] = inspected.stdout.trim().split("\n");
    if (
      inspected.exitCode !== 0
      || recordedRunId !== runId
      || resultPath === undefined
      || !isAbsolute(resultPath)
      || basename(resultPath) !== "result.json"
    ) {
      throw new Error(`Runner is not recoverable: ${runId}`);
    }
    return { containerId, resultPath };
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
      throw new Error("Both runner credentials are required");
    }
    const credentials: Record<string, string> = {
      [this.modelCredentialEnvironmentName]: modelToken,
    };
    if (shadowMode) credentials.AIDD_AUTOPILOT_SHADOW = "1";
    else credentials.GH_TOKEN = githubToken as string;
    return {
      ...dockerHostEnvironment(this.environment),
      ...credentials,
    };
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

function bindMount(path: string): string {
  if (path.includes(",")) throw new Error("Docker bind mount paths must not contain commas");
  return `type=bind,source=${path},target=${path}`;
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
