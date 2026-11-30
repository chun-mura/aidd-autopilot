import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { isPermanentFailure } from "@aidd-autopilot/core";
import {
  EmergencyStopError,
  RUN_PROGRESS_FILE,
  RuntimeUnavailableError,
  StagedDockerRunner,
  readRunProgress,
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
  type StagedRunnerLimits,
  type StagedRunnerOptions,
} from "../src/index.js";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const TIP = "c".repeat(40);
const BASE = "b".repeat(40);
const MODEL_SECRET = `AIDD_FAKE_SECRET_${randomBytes(6).toString("hex")}`;
const GITHUB_SECRET = `AIDD_FAKE_SECRET_${randomBytes(6).toString("hex")}`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface FakeBehavior {
  agentExitCode?: number;
  agentHangsUntilKilled?: boolean;
  agentStderr?: string;
  ingestVerdict?: "accept" | "reject";
  omitBundle?: boolean;
  resultStatus?: RunResult["status"];
  missingRuntime?: boolean;
  teardownLeftover?: boolean;
  seedExitCode?: number;
  seedStderr?: string;
  depsExitCode?: number;
  depsStderr?: string;
  ingestExitCode?: number;
  volumeCreateFails?: boolean;
  holderStartFails?: boolean;
  proxyStartFails?: boolean;
  publishExitCode?: number;
  publishStdout?: string;
  /** What each egress proxy's `docker logs` returns, as squid writes its access log. */
  proxyLog?: string;
  /** `docker logs` exits non-zero with no output. */
  proxyLogFails?: boolean;
  /** `docker logs` exits non-zero with the output it had, as when the output passes its cap. */
  proxyLogTruncated?: boolean;
  /** The command runner itself throws while reading the log. */
  proxyLogThrows?: boolean;
  /** The agent's manifest lists the reserved denial artifact name. */
  agentDeclaresDenialArtifact?: boolean;
  /** The agent's own result claims a denial count. */
  agentClaimsDenialCount?: number;
  /** Knowledge settings pinned in the request (Issue #30). */
  requestKnowledge?: RunRequest["knowledge"];
  /** The knowledge part of the ingest report. */
  ingestKnowledge?: unknown;
  /** Extra artifacts in the agent's result, and whether a knowledge.bundle is in its manifest. */
  agentArtifacts?: Record<string, string>;
  knowledgeBundle?: boolean;
  /** The agent's own result claims risk path matches. */
  agentClaimsRiskPathMatches?: string[];
  /** What the ingest report says about risk path matches (default: the field is absent). */
  ingestRiskPathMatches?: unknown;
  /** Called as each stage container starts, before the fake answers for it. */
  onStageRun?: (stage: string) => Promise<void>;
}

/** Simulates the Docker CLI calls the staged runner makes, and records each one. */
class FakeDocker implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];
  private resolveHang: ((result: CommandResult) => void) | undefined;

  constructor(
    private readonly behavior: FakeBehavior,
    private readonly onIngest: (invocation: CommandInvocation) => Promise<void>,
    private readonly onAgent: () => Promise<void>,
  ) {}

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    if (this.behavior.missingRuntime === true) throw new RuntimeUnavailableError(invocation.command);
    const args = invocation.arguments;
    if (args[0] === "network" && args[1] === "inspect") return result(1, "", "No such network");
    if (args[0] === "network" && args[1] === "ls") return result(0, "");
    if (args[0] === "volume" && args[1] === "create" && this.behavior.volumeCreateFails === true) return result(1, "", "volume create failed");
    if (args[0] === "run" && this.behavior.holderStartFails === true && args.some((argument) => argument.endsWith("-holder"))) {
      return result(1, "", "holder start failed");
    }
    if (args[0] === "run" && this.behavior.proxyStartFails === true && args.some((argument) => argument.endsWith("-proxy"))) {
      return result(1, "", "proxy start failed");
    }
    if (args[0] === "volume" && args[1] === "ls") return result(0, "");
    if (args[0] === "ps") {
      return result(0, this.behavior.teardownLeftover === true && this.invocations.length > 0 ? "leftover-1\n" : "");
    }
    if (args[0] === "exec") return result(0, "");
    if (args[0] === "logs") {
      if (this.behavior.proxyLogThrows === true) throw new Error("socket closed while reading logs");
      if (this.behavior.proxyLogFails === true) return result(1, "", "no such container");
      if (this.behavior.proxyLogTruncated === true) return result(1, this.behavior.proxyLog ?? "", "");
      return result(0, this.behavior.proxyLog ?? "");
    }
    if (args[0] === "kill") {
      this.resolveHang?.(result(137, ""));
      this.resolveHang = undefined;
      return result(0, "");
    }
    if (args[0] === "inspect") {
      const format = args[2] ?? "";
      if (format === "{{json .HostConfig}}") {
        return result(0, JSON.stringify({
          Memory: 4294967296, MemorySwap: 4294967296, NanoCpus: 2000000000, PidsLimit: 512,
          ReadonlyRootfs: true, CapDrop: ["ALL"], CapAdd: null, SecurityOpt: ["no-new-privileges"],
          Tmpfs: { "/tmp": "rw" }, Ulimits: [{ Name: "nofile", Soft: 1024, Hard: 4096 }],
          NetworkMode: "none", Init: true, Binds: null,
        }));
      }
      if (format === "{{json .State}}") return result(0, JSON.stringify({ OOMKilled: false, ExitCode: 0 }));
      return result(0, "");
    }
    if (args[0] === "rm" || args[0] === "volume" || args[0] === "network") return result(0, "");
    if (args[0] === "run" && args.includes("-d")) return result(0, "proxy-container-id\n");
    if (args[0] === "run") {
      const stage = stageOf(args);
      if (stage !== undefined) await this.behavior.onStageRun?.(stage);
      if (stage === "agent") {
        await this.onAgent();
        if (this.behavior.agentStderr !== undefined) return result(1, "", this.behavior.agentStderr);
        if (this.behavior.agentHangsUntilKilled === true) {
          return new Promise<CommandResult>((resolve) => { this.resolveHang = resolve; });
        }
        return result(this.behavior.agentExitCode ?? 0, "");
      }
      if (stage === "seed" && this.behavior.seedExitCode !== undefined) {
        return result(this.behavior.seedExitCode, "", this.behavior.seedStderr ?? "seed failed");
      }
      if (stage === "deps" && this.behavior.depsExitCode !== undefined) {
        return result(this.behavior.depsExitCode, "", this.behavior.depsStderr ?? "deps failed");
      }
      if (stage === "ingest") {
        if (this.behavior.ingestExitCode !== undefined) return result(this.behavior.ingestExitCode, "", "ingest failed");
        await this.onIngest(invocation);
        return result(this.behavior.ingestVerdict === "reject" ? 1 : 0, "");
      }
      if (stage === "publish") return result(this.behavior.publishExitCode ?? 0, this.behavior.publishStdout ?? "");
      return result(0, "");
    }
    return result(0, "");
  }

  stageRuns(stage: string): CommandInvocation[] {
    return this.invocations.filter((invocation) =>
      invocation.arguments[0] === "run" && !invocation.arguments.includes("-d") && stageOf(invocation.arguments) === stage);
  }
}

function result(exitCode: number, stdout: string, stderr = ""): CommandResult {
  return { exitCode, stdout, stderr };
}

function stageOf(args: readonly string[]): string | undefined {
  const label = args.find((argument) => argument.startsWith("dev.aidd-autopilot.stage="));
  return label?.split("=")[1];
}

function runResult(status: RunResult["status"], artifacts: Record<string, string>): RunResult {
  return { schema_version: 1, run_id: RUN_ID, status, finished_at: "2026-11-28T00:00:00.000Z", artifacts };
}

/** Writes the quarantine the ingest stage would leave: a verified manifest, events, and optionally a bundle. */
async function writeQuarantine(
  directory: string,
  status: RunResult["status"],
  artifacts: Record<string, string>,
  withBundle: boolean,
  extra: { declareDenialArtifact?: boolean; claimedDenialCount?: number; claimedRiskPathMatches?: string[]; ingestRiskPathMatches?: unknown; knowledgeBundle?: boolean; ingestKnowledge?: unknown } = {},
): Promise<void> {
  const events = `${JSON.stringify({ schema_version: 1, run_id: RUN_ID, type: "phase_completed", occurred_at: "2026-11-28T00:00:00.000Z", phase: "workflow" })}\n`;
  const files: Record<string, Buffer> = { "events.ndjson": Buffer.from(events) };
  if (withBundle) files["branch.bundle"] = Buffer.from("bundle-bytes");
  if (extra.declareDenialArtifact === true) files["egress-denials.json"] = Buffer.from("{}\n");
  if (extra.knowledgeBundle === true) files["knowledge.bundle"] = Buffer.from("knowledge-bundle-bytes");
  const manifest = `${JSON.stringify({
    schema_version: 1,
    artifacts: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")])),
  })}\n`;
  const manifestSha = createHash("sha256").update(manifest).digest("hex");
  const manifestFile = `manifest.${manifestSha}.json`;
  const value = {
    ...runResult(status, artifacts),
    manifest: { file: manifestFile, sha256: manifestSha },
    ...(extra.claimedDenialCount === undefined ? {} : { egress_denied_count: extra.claimedDenialCount }),
    ...(extra.claimedRiskPathMatches === undefined ? {} : { risk_path_matches: extra.claimedRiskPathMatches }),
  };
  await mkdir(directory, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(directory, name), bytes);
  await writeFile(join(directory, manifestFile), manifest);
  await writeFile(join(directory, "result.json"), `${JSON.stringify(value)}\n`);
  await writeFile(join(directory, "ingest-report.json"), `${JSON.stringify({
    schema_version: 1, verdict: "accept", reasons: [], base: BASE, branch: "aidd/issue-1", status, tip: TIP,
    counts: { files: 3, total_bytes: 10, commits: 1 }, limits: {},
    ...(extra.ingestKnowledge === undefined ? {} : { knowledge: extra.ingestKnowledge }),
    ...(extra.ingestRiskPathMatches === undefined ? {} : { risk_path_matches: extra.ingestRiskPathMatches }),
  })}\n`);
}

async function writeIngestReject(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "ingest-report.json"), `${JSON.stringify({
    schema_version: 1, verdict: "reject", reasons: ["missing-file:result.json"], base: BASE, branch: "aidd/issue-1",
    status: null, tip: null, counts: { files: 0, total_bytes: 0, commits: 0 }, limits: {},
  })}\n`);
}

async function fixture(options: { reviewRisk?: RunRequest["review_risk"]; shadowMode?: boolean; behavior?: FakeBehavior; maxWallClockSeconds?: number; graceSeconds?: number; artifactsDirectoryOverride?: string; limits?: Partial<StagedRunnerLimits>; testing?: StagedRunnerOptions["testing"]; emergencyStopRequested?: StagedRunnerOptions["emergencyStopRequested"]; runnerGitHubCredential?: StagedRunnerOptions["runnerGitHubCredential"]; revokeRunnerGitHubCredential?: StagedRunnerOptions["revokeRunnerGitHubCredential"]; warn?: StagedRunnerOptions["warn"]; followUp?: { headSha: string } } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aidd-staged-"));
  temporaryDirectories.push(root);
  const artifactRoot = join(root, "artifacts");
  const artifactDirectory = join(artifactRoot, RUN_ID);
  const prepared = join(root, "prepared");
  await mkdir(artifactDirectory, { recursive: true });
  await mkdir(join(prepared, "input"), { recursive: true });
  const bundle = Buffer.from("base-bundle-bytes");
  await writeFile(join(prepared, "input", "base.bundle"), bundle);
  await chmod(join(prepared, "input", "base.bundle"), 0o400);
  await writeFile(join(prepared, "base.json"), `${JSON.stringify({
    schema_version: 1,
    repository: "owner/repo",
    base_sha: BASE,
    bundle_sha256: createHash("sha256").update(bundle).digest("hex"),
  })}\n`);
  const request: RunRequest = {
    schema_version: 1,
    run_id: RUN_ID,
    task: { provider: "github", repository: "owner/repo", issue_number: 1 },
    issue_context: { title: "t", body: "b", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: options.maxWallClockSeconds ?? 60, max_attempts: 1 },
    workspace: { branch: "aidd/issue-1", artifact_dir: artifactDirectory, working_dir: prepared },
    ...(options.behavior?.requestKnowledge === undefined ? {} : { knowledge: options.behavior.requestKnowledge }),
    ...(options.followUp === undefined ? {} : {
      kind: "follow_up" as const,
      follow_up: { pull_request: { number: 12, url: "https://github.com/owner/repo/pull/12" }, head_sha: options.followUp.headSha, findings: [] },
    }),
    ...(options.reviewRisk === undefined ? {} : { review_risk: options.reviewRisk }),
  };
  const requestPath = join(artifactDirectory, "request.json");
  await writeFile(requestPath, `${JSON.stringify(request)}\n`);
  const behavior = options.behavior ?? {};
  const quarantine = join(prepared, "quarantine");
  // The agent leaves a result only when it exits cleanly without being killed or stopped by stderr.
  const agentProducedResult = (behavior.agentExitCode ?? 0) === 0
    && behavior.agentHangsUntilKilled !== true
    && behavior.agentStderr === undefined;
  const docker = new FakeDocker(
    behavior,
    async () => {
      if (behavior.ingestVerdict === "reject" || !agentProducedResult) {
        await writeIngestReject(quarantine);
        return;
      }
      await writeQuarantine(quarantine, behavior.resultStatus ?? "succeeded", { branch: "aidd/issue-1", pr_title: "T", pr_body: "B", ...behavior.agentArtifacts }, behavior.omitBundle !== true, {
        knowledgeBundle: behavior.knowledgeBundle === true,
        ingestKnowledge: behavior.ingestKnowledge,
        declareDenialArtifact: behavior.agentDeclaresDenialArtifact === true,
        ...(behavior.agentClaimsDenialCount === undefined ? {} : { claimedDenialCount: behavior.agentClaimsDenialCount }),
        ...(behavior.agentClaimsRiskPathMatches === undefined ? {} : { claimedRiskPathMatches: behavior.agentClaimsRiskPathMatches }),
        ...(behavior.ingestRiskPathMatches === undefined ? {} : { ingestRiskPathMatches: behavior.ingestRiskPathMatches }),
      });
    },
    async () => undefined,
  );
  const options_: StagedRunnerOptions = {
    image: `aidd-autopilot-runner@sha256:${"a".repeat(64)}`,
    proxyImage: `aidd-autopilot-proxy@sha256:${"e".repeat(64)}`,
    runtime: "/usr/local/bin/docker",
    artifactRoot,
    egress: { deps: ["registry.npmjs.org"], agent: ["api.anthropic.com"], publish: ["github.com"] },
    limits: {
      cpus: 2, memory: "4g", pidsLimit: 512, workspaceSize: "2g", tmpSize: "512m", outputSize: "768m",
      maxArtifactBytes: 64 * 1024 * 1024, maxBundleBytes: 512 * 1024 * 1024, maxArtifactFiles: 2000, ingestTimeoutSeconds: 120,
      graceSeconds: options.graceSeconds ?? 0,
      ...options.limits,
    },
    modelToken: MODEL_SECRET,
    modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN",
    runnerGitHubCredential: options.runnerGitHubCredential ?? (async () => ({ token: GITHUB_SECRET, expires_at: "2099-01-01T00:00:00Z" })),
    revokeRunnerGitHubCredential: options.revokeRunnerGitHubCredential ?? (async () => undefined),
    warn: options.warn ?? (() => undefined),
    commandRunner: docker,
    environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    now: () => new Date("2026-11-28T00:00:00.000Z"),
    ...(options.shadowMode === true ? { shadowMode: true } : {}),
    ...(options.testing === undefined ? {} : { testing: options.testing }),
    ...(options.emergencyStopRequested === undefined ? {} : { emergencyStopRequested: options.emergencyStopRequested }),
  };
  const launcher = new StagedDockerRunner(options_);
  return { launcher, docker, requestPath, artifactDirectory, prepared, request, root };
}

describe("StagedDockerRunner", () => {
  it("runs seed, deps, agent, ingest, and publish with the isolation flags for each stage", async () => {
    const { launcher, docker, requestPath, artifactDirectory, prepared } = await fixture();

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run);

    expect(run).toEqual({ run_id: RUN_ID, base_sha: BASE });
    expect(collected).toMatchObject({ status: "succeeded", run_id: RUN_ID });
    expect(docker.stageRuns("seed")).toHaveLength(1);

    const seed = docker.stageRuns("seed")[0]!.arguments;
    expect(seed).toEqual(expect.arrayContaining(["--network", "none", "--user", "10001:10001", "--read-only", "--cap-drop", "ALL"]));
    expect(seed).not.toContain("-i");
    expect(seed).not.toContain("SETUID");
    expect(seed).toEqual(expect.arrayContaining([
      "--mount", `type=bind,source=${join(prepared, "input")},target=/run/aidd-input,readonly`,
    ]));
    expect(seed).toEqual(expect.arrayContaining(["--entrypoint", "/bin/sh"]));
    // Seed sees the workspace only, never the output volume.
    expect(seed).toEqual(expect.arrayContaining(["--volumes-from", `aap-${RUN_ID}-workspace-holder`]));
    expect(seed).not.toContain(`aap-${RUN_ID}-output-holder`);

    const deps = docker.stageRuns("deps")[0]!.arguments;
    expect(deps).not.toContain("none");
    expect(deps).toEqual(expect.arrayContaining(["--user", "10001:10001", "-e", "HTTPS_PROXY=http://aap-" + RUN_ID + "-proxy:3128"]));

    const agent = docker.stageRuns("agent")[0]!;
    expect(agent.arguments).toEqual(expect.arrayContaining([
      "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID",
      "--security-opt", "no-new-privileges", "--memory", "4g", "--memory-swap", "4g",
      "--pids-limit", "512", "--cpus", "2", "--ulimit", "nofile=1024:4096", "--init", "--read-only", "-i",
    ]));
    // The agent is attached to the run's internal network only, never to the default bridge.
    expect(agent.arguments).toEqual(expect.arrayContaining(["--network", `aap-${RUN_ID}-net`]));
    expect(agent.arguments).not.toEqual(expect.arrayContaining(["--network", "bridge"]));
    expect(agent.input).toBe(`${JSON.stringify({ schema: "aidd-runner-secrets/v1", model_token: MODEL_SECRET })}\n`);

    const ingest = docker.stageRuns("ingest")[0]!.arguments;
    expect(ingest).toEqual(expect.arrayContaining(["--network", "none", "--user", "0:0", "--entrypoint", "/usr/local/bin/node"]));
    // Run volumes are shared through their holder containers, and ingest mounts the output read-only.
    expect(ingest).toEqual(expect.arrayContaining(["--volumes-from", `aap-${RUN_ID}-output-holder:ro`]));
    expect(ingest).not.toContain(`aap-${RUN_ID}-workspace-holder`);
    expect(ingest).toEqual(expect.arrayContaining(["--max-file-bytes", String(64 * 1024 * 1024)]));

    const publish = docker.stageRuns("publish")[0]!;
    expect(publish.arguments).toEqual(expect.arrayContaining(["--user", "10000:10000", "--remote", "https://github.com/owner/repo.git", "--expected-tip", TIP]));
    expect(publish.input).toBe(`${JSON.stringify({ schema: "aidd-runner-secrets/v1", token: GITHUB_SECRET, expires_at: "2099-01-01T00:00:00Z" })}\n`);

    await expect(stat(join(artifactDirectory, "result.json"))).resolves.toBeDefined();
    expect((await stat(join(artifactDirectory, "result.json"))).mode & 0o777).toBe(0o400);
  });

  it("passes the exact docker argument vector for the seed stage", async () => {
    const { launcher, docker, requestPath, prepared } = await fixture();

    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    expect(docker.stageRuns("seed")[0]!.arguments).toEqual([
      "run",
      "--name", `aap-${RUN_ID}-seed`,
      "--label", `dev.aidd-autopilot.run-id=${RUN_ID}`,
      "--label", "dev.aidd-autopilot.stage=seed",
      "--init", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--cpus", "2", "--memory", "4g", "--memory-swap", "4g",
      "--pids-limit", "512", "--ulimit", "nofile=1024:4096",
      "--network", "none",
      "--user", "10001:10001",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=512m",
      "--tmpfs", "/home/workflow:rw,nosuid,nodev,size=512m,uid=10001,gid=10001,mode=0700",
      "--mount", `type=bind,source=${join(prepared, "input")},target=/run/aidd-input,readonly`,
      "--volumes-from", `aap-${RUN_ID}-workspace-holder`,
      "-e", "PATH=/usr/local/bin:/usr/bin:/bin",
      "-e", "HOME=/home/workflow",
      "--entrypoint", "/bin/sh",
      `aidd-autopilot-runner@sha256:${"a".repeat(64)}`,
      "-c", expect.stringContaining("git -c core.hooksPath=/dev/null fetch"),
      "sh", "aidd/issue-1", BASE, "https://github.com/owner/repo.git",
    ]);
  });

  it("keeps every secret value out of docker arguments and environment", async () => {
    const { launcher, docker, requestPath } = await fixture();

    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    for (const invocation of docker.invocations) {
      const serializedArguments = JSON.stringify(invocation.arguments);
      const serializedEnvironment = JSON.stringify(invocation.environment ?? {});
      for (const secret of [MODEL_SECRET, GITHUB_SECRET]) {
        expect(serializedArguments).not.toContain(secret);
        expect(serializedEnvironment).not.toContain(secret);
      }
    }
    const withInput = docker.invocations.filter((invocation) => invocation.input !== undefined).map((invocation) => stageOf(invocation.arguments));
    expect(withInput).toEqual(["agent", "publish"]);
    expect(docker.stageRuns("agent")[0]!.input).toContain(MODEL_SECRET);
    expect(docker.stageRuns("agent")[0]!.input).not.toContain(GITHUB_SECRET);
    expect(docker.stageRuns("publish")[0]!.input).toContain(GITHUB_SECRET);
    expect(docker.stageRuns("publish")[0]!.input).not.toContain(MODEL_SECRET);
  });

  it("tears down the run after a failed agent stage and returns a blocked result without publishing", async () => {
    const { launcher, docker, requestPath, artifactDirectory } = await fixture({ behavior: { agentExitCode: 3 } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run);

    expect(collected).toMatchObject({ status: "blocked", artifacts: { failure_code: "runner_failed" } });
    expect(docker.stageRuns("publish")).toEqual([]);
    expect(docker.invocations.some((invocation) => invocation.arguments[0] === "ps")).toBe(true);
    await expect(stat(join(artifactDirectory, "result.json"))).resolves.toBeDefined();
    await launcher.cleanup(run);
  });

  it("kills the agent stage at the wall-clock deadline and records the timeout", async () => {
    const { launcher, docker, requestPath, prepared } = await fixture({
      behavior: { agentHangsUntilKilled: true },
      maxWallClockSeconds: 1,
      graceSeconds: 0,
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run);

    expect(collected).toMatchObject({ status: "blocked", artifacts: { failure_code: "runner_timeout" } });
    expect(docker.invocations.some((invocation) => invocation.arguments[0] === "kill")).toBe(true);
    const limits = JSON.parse(await readFile(join(prepared, "limits.json"), "utf8")) as { stages: Record<string, { timed_out: boolean; exit_code: number }> };
    expect(limits.stages.agent).toMatchObject({ timed_out: true, exit_code: 137 });
  });

  it("writes limits.json from the effective HostConfig with zero leftovers and no environment", async () => {
    const { launcher, requestPath, prepared } = await fixture();

    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    const text = await readFile(join(prepared, "limits.json"), "utf8");
    const limits = JSON.parse(text) as {
      stages: Record<string, { host_config: Record<string, unknown> }>;
      teardown: { containers: number; volumes: number; networks: number };
    };
    expect(limits.teardown).toEqual({ containers: 0, volumes: 0, networks: 0 });
    expect(limits.stages.agent?.host_config).toMatchObject({
      Memory: 4294967296, NanoCpus: 2000000000, PidsLimit: 512, ReadonlyRootfs: true, CapDrop: ["ALL"],
    });
    expect(Object.keys(limits.stages.agent!.host_config).sort()).toEqual([
      "CapAdd", "CapDrop", "Init", "Memory", "MemorySwap", "NanoCpus", "NetworkMode", "PidsLimit", "ReadonlyRootfs", "SecurityOpt", "Tmpfs", "Ulimits",
    ]);
    expect(text).not.toContain("Env");
    expect(text).not.toContain(MODEL_SECRET);
  });

  it("fails permanently, and does not retry, when the container runtime is missing", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { missingRuntime: true } });

    const run = await launcher.launch(requestPath);
    const error = await launcher.collect(run).then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(isPermanentFailure(error)).toBe(true);
    expect((error as Error).message).toContain("Container runtime is not available");
  });

  it("ends a vanished stage container as a failed result, with the cause in its message", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { agentStderr: "Error: No such container: aap-run-agent" } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("vanished during the agent stage");
  });

  it("ends a succeeded result whose verified quarantine has no branch bundle as a failed result", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { omitBundle: true } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("no verified branch bundle");
  });

  it("refuses a split_proposed result whose verified quarantine has no branch bundle", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { omitBundle: true, resultStatus: "split_proposed" } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("no verified branch bundle");
  });

  it("publishes the design branch of a split_proposed result", async () => {
    const { launcher, docker, requestPath } = await fixture({ behavior: { resultStatus: "split_proposed" } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run);

    expect(collected).toMatchObject({ status: "split_proposed" });
    expect(docker.stageRuns("publish")).toHaveLength(1);
  });

  it("never publishes on a shadow run, even when the branch is accepted", async () => {
    const { launcher, docker, requestPath } = await fixture({ shadowMode: true });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run);

    expect(collected).toMatchObject({ status: "succeeded" });
    expect(docker.stageRuns("publish")).toEqual([]);
  });

  it("asks for the runner credential once, for the run repository, only after ingest accepted the branch", async () => {
    const minted: Array<{ repository: string; stagesBefore: number }> = [];
    let docker: Awaited<ReturnType<typeof fixture>>["docker"] | undefined;
    const built = await fixture({
      runnerGitHubCredential: async (repository) => {
        minted.push({ repository, stagesBefore: docker?.stageRuns("ingest").length ?? -1 });
        return { token: GITHUB_SECRET, expires_at: "2026-11-28T01:00:00Z" };
      },
    });
    docker = built.docker;

    await built.launcher.collect(await built.launcher.launch(built.requestPath));

    expect(minted).toEqual([{ repository: "owner/repo", stagesBefore: 1 }]);
    expect(built.docker.stageRuns("publish")[0]!.input)
      .toBe(`${JSON.stringify({ schema: "aidd-runner-secrets/v1", token: GITHUB_SECRET, expires_at: "2026-11-28T01:00:00Z" })}\n`);
  });

  it.each([
    ["a shadow run", { shadowMode: true }],
    ["a rejected branch", { behavior: { ingestVerdict: "reject" as const } }],
    ["a stop before publish", { emergencyStopRequested: async (stage: string) => stage === "publish" }],
  ])("mints no runner credential for %s", async (_, options) => {
    let minted = 0;
    const { launcher, requestPath } = await fixture({
      ...options,
      runnerGitHubCredential: async () => { minted += 1; return { token: GITHUB_SECRET, expires_at: "2099-01-01T00:00:00Z" }; },
    });

    await launcher.collect(await launcher.launch(requestPath)).catch(() => undefined);

    expect(minted).toBe(0);
  });

  it("does not start the publish stage when the runner credential expires before the stage could finish", async () => {
    // The fixture clock is 2026-11-28T00:00:00Z and the publish stage may take 300 s.
    const { launcher, docker, requestPath } = await fixture({
      runnerGitHubCredential: async () => ({ token: GITHUB_SECRET, expires_at: "2026-11-28T00:05:30Z" }),
    });

    const collected = await launcher.collect(await launcher.launch(requestPath)) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("expires before the publish stage");
    expect(JSON.stringify(collected)).not.toContain(GITHUB_SECRET);
    expect(docker.stageRuns("publish")).toEqual([]);
  });

  it.each([
    ["after a successful publish", {}, true],
    ["after a failed publish", { publishExitCode: 1 }, false],
  ])("revokes the runner credential %s", async (_, behavior, succeeds) => {
    const revoked: string[] = [];
    const { launcher, docker, requestPath } = await fixture({
      behavior,
      revokeRunnerGitHubCredential: async (credential) => {
        revoked.push(`${credential.token}:${docker.stageRuns("publish").length}`);
      },
    });

    const collected = await launcher.collect(await launcher.launch(requestPath)) as RunResult;

    expect(collected.status).toBe(succeeds ? "succeeded" : "failed");
    expect(revoked).toEqual([`${GITHUB_SECRET}:1`]);
  });

  it("revokes a runner credential that was refused for its expiry, and none that was never issued", async () => {
    const revoked: string[] = [];
    const short = await fixture({
      runnerGitHubCredential: async () => ({ token: GITHUB_SECRET, expires_at: "2026-11-28T00:05:30Z" }),
      revokeRunnerGitHubCredential: async (credential) => { revoked.push(credential.token); },
    });
    await short.launcher.collect(await short.launcher.launch(short.requestPath)).catch(() => undefined);
    expect(revoked).toEqual([GITHUB_SECRET]);

    const failed = await fixture({
      runnerGitHubCredential: async () => { throw new Error("HTTP 422"); },
      revokeRunnerGitHubCredential: async (credential) => { revoked.push(credential.token); },
    });
    await failed.launcher.collect(await failed.launcher.launch(failed.requestPath)).catch(() => undefined);
    expect(revoked).toEqual([GITHUB_SECRET]);
  });

  it("keeps the run outcome when revocation fails, and warns without the token", async () => {
    const warnings: string[] = [];
    const { launcher, requestPath } = await fixture({
      revokeRunnerGitHubCredential: async () => { throw new Error(`revocation refused for ${GITHUB_SECRET}`); },
      warn: (message) => warnings.push(message),
    });

    const collected = await launcher.collect(await launcher.launch(requestPath));

    expect(collected).toMatchObject({ status: "succeeded" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not be revoked");
    expect(warnings[0]).not.toContain(GITHUB_SECRET);
  });

  it("ends the run as a failed result without a publish container when the runner credential cannot be issued", async () => {
    const { launcher, docker, requestPath } = await fixture({
      runnerGitHubCredential: async () => { throw new Error("GitHub App installation token request for owner failed with HTTP 422"); },
    });

    const collected = await launcher.collect(await launcher.launch(requestPath)) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("HTTP 422");
    expect(docker.stageRuns("publish")).toEqual([]);
  });

  it("starts no stage after a stop is in force, and the run ends as an emergency stop with nothing published", async () => {
    const requested: string[] = [];
    const { launcher, docker, requestPath } = await fixture({
      emergencyStopRequested: async (stage) => {
        requested.push(stage);
        return stage === "publish";
      },
    });

    const run = await launcher.launch(requestPath);
    await expect(launcher.collect(run)).rejects.toBeInstanceOf(EmergencyStopError);

    expect(requested).toContain("publish");
    expect(docker.stageRuns("ingest")).toHaveLength(1);
    expect(docker.stageRuns("publish")).toEqual([]);
  });

  it("records each stage in the workspace's progress file right before that stage's container starts", async () => {
    const seen: Array<{ stage: string; progress: unknown }> = [];
    let workspace = "";
    const { launcher, requestPath, prepared, artifactDirectory } = await fixture({
      behavior: { onStageRun: async (stage) => { seen.push({ stage, progress: await readRunProgress(workspace) }); } },
    });
    workspace = prepared;

    await launcher.collect(await launcher.launch(requestPath));

    const startedAt = "2026-11-28T00:00:00.000Z";
    expect(seen).toEqual(["seed", "deps", "agent", "ingest", "publish"].map((stage) => ({ stage, progress: { stage, started_at: startedAt } })));
    expect((await stat(join(prepared, RUN_PROGRESS_FILE))).mode & 0o777).toBe(0o600);
    // The progress file stays out of the verified artifact directory.
    expect(await readdir(artifactDirectory)).not.toContain(RUN_PROGRESS_FILE);
  });

  it("keeps the run outcome when the progress file cannot be written, and warns without the host path", async () => {
    const warnings: string[] = [];
    const { launcher, requestPath, prepared } = await fixture({ warn: (message) => warnings.push(message) });
    // A non-empty directory in the file's place makes every rename onto it fail.
    await mkdir(join(prepared, RUN_PROGRESS_FILE, "occupied"), { recursive: true });

    await expect(launcher.collect(await launcher.launch(requestPath))).resolves.toMatchObject({ status: "succeeded" });
    expect(warnings.some((warning) => warning.includes(`Run progress for run ${RUN_ID} could not be written`))).toBe(true);
    expect(warnings.join("\n")).not.toContain(prepared);
  });

  it("refuses to launch when the prepared bundle no longer matches its recorded digest", async () => {
    const { launcher, requestPath, prepared } = await fixture();
    await chmod(join(prepared, "input", "base.bundle"), 0o600);
    await writeFile(join(prepared, "input", "base.bundle"), "tampered");

    await expect(launcher.launch(requestPath)).rejects.toThrow("digest does not match");
  });

  it("refuses a request whose artifact directory does not belong to its run id", async () => {
    const { launcher, requestPath, root } = await fixture();
    const misplaced = join(root, "elsewhere", "request.json");
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await writeFile(misplaced, await readFile(requestPath, "utf8"));

    await expect(launcher.launch(misplaced)).rejects.toThrow("must be inside its artifact directory");
  });

  it("reports a permanent failure when teardown leaves resources behind", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { teardownLeftover: true } });

    const run = await launcher.launch(requestPath);
    const error = await launcher.collect(run).then(() => undefined, (caught: unknown) => caught);

    expect(isPermanentFailure(error)).toBe(true);
    expect((error as Error).message).toContain("remain after teardown");
  });

  it("starts one pipeline when two launches of the same run race, and refuses the second before any docker call", async () => {
    const { launcher, docker, requestPath } = await fixture();

    const settled = await Promise.allSettled([launcher.launch(requestPath), launcher.launch(requestPath)]);
    const fulfilled = settled.filter((entry): entry is PromiseFulfilledResult<{ run_id: string; base_sha?: string }> => entry.status === "fulfilled");
    const rejected = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain("already active");
    const run = fulfilled[0]!.value;
    await launcher.collect(run);
    await launcher.cleanup(run);
    // One agent container: the duplicate must not start a second pipeline or tear down the first.
    expect(docker.stageRuns("agent")).toHaveLength(1);
  });

  it("refuses to recover a run after a controller restart, so the run is blocked and cleaned up", async () => {
    const { launcher } = await fixture();

    const error = await launcher.collect({ run_id: RUN_ID }).then(() => undefined, (caught: unknown) => caught);

    expect(isPermanentFailure(error)).toBe(true);
    expect((error as Error).message).toContain("not recoverable");
  });
});

describe("StagedDockerRunner knowledge proposals", () => {
  const knowledge = { enabled: true, paths: ["CLAUDE.md", "docs/agents/**"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5 };
  const KNOWLEDGE_TIP = "d".repeat(40);
  const accepted = { touched_paths: [], proposal: { verdict: "accept", reasons: [], tip: KNOWLEDGE_TIP, files: [{ path: "CLAUDE.md", added_lines: 2 }] } };

  async function knowledgeRun(behavior: FakeBehavior, options: { shadowMode?: boolean } = {}) {
    const run = await fixture({ ...options, behavior: { requestKnowledge: knowledge, agentArtifacts: { knowledge_branch: "aidd/issue-1-knowledge", knowledge_summary: "要約" }, knowledgeBundle: true, ...behavior } });
    const collected = await run.launcher.collect(await run.launcher.launch(run.requestPath)) as RunResult;
    const manifest = JSON.parse(await readFile(join(run.artifactDirectory, collected.manifest!.file), "utf8")) as { artifacts: Record<string, string> };
    return { ...run, collected, manifest };
  }

  it("passes the knowledge settings to ingest, and only the paths when proposals are disabled", async () => {
    const enabled = await knowledgeRun({ ingestKnowledge: accepted });
    const ingestArguments = enabled.docker.stageRuns("ingest")[0]!.arguments;
    expect(ingestArguments.join(" ")).toContain("--knowledge-path CLAUDE.md --knowledge-path docs/agents/** --knowledge-branch aidd/issue-1-knowledge --knowledge-max-added-lines 40 --knowledge-max-bytes 4096");
    const disabled = await knowledgeRun({ requestKnowledge: { ...knowledge, enabled: false }, ingestKnowledge: { touched_paths: [] }, knowledgeBundle: false, agentArtifacts: {} });
    const disabledArguments = disabled.docker.stageRuns("ingest")[0]!.arguments;
    expect(disabledArguments).toContain("--knowledge-path");
    expect(disabledArguments).not.toContain("--knowledge-branch");
  });

  it("publishes an accepted knowledge branch with the work branch and records its files", async () => {
    const { docker, collected, manifest } = await knowledgeRun({
      ingestKnowledge: accepted,
      publishStdout: `${JSON.stringify({ status: "published", branch: "aidd/issue-1", tip: TIP, knowledge: { status: "published", branch: "aidd/issue-1-knowledge", tip: KNOWLEDGE_TIP } })}\n`,
    });
    const publishArguments = docker.stageRuns("publish")[0]!.arguments.join(" ");
    expect(publishArguments).toContain(`--knowledge-bundle /run/aidd-publish/knowledge.bundle --knowledge-branch aidd/issue-1-knowledge --knowledge-expected-tip ${KNOWLEDGE_TIP} --time-budget-ms 270000`);
    expect(collected).toMatchObject({
      status: "succeeded",
      artifacts: { knowledge_branch: "aidd/issue-1-knowledge", knowledge_files: '[{"path":"CLAUDE.md","added_lines":2}]', knowledge_summary: "要約" },
    });
    expect(manifest.artifacts).toHaveProperty("knowledge.bundle");
  });

  it("drops the proposal and keeps the work branch when the knowledge push fails", async () => {
    const { collected, manifest } = await knowledgeRun({
      ingestKnowledge: accepted,
      publishStdout: `${JSON.stringify({ status: "published", branch: "aidd/issue-1", tip: TIP, knowledge: { status: "refused", code: "push-failed" } })}\n`,
    });
    expect(collected.status).toBe("succeeded");
    expect(collected.artifacts).not.toHaveProperty("knowledge_branch");
    expect(collected.artifacts.knowledge_rejected).toBe("publish-failed:push-failed");
    expect(manifest.artifacts).not.toHaveProperty("knowledge.bundle");
  });

  it("drops a proposal ingest rejected, and does not pass it to publish", async () => {
    const { docker, collected, manifest } = await knowledgeRun({
      ingestKnowledge: { touched_paths: [], proposal: { verdict: "reject", reasons: ["knowledge-not-knowledge-file:src/x.md"], tip: null, files: [] } },
    });
    expect(collected.status).toBe("succeeded");
    expect(collected.artifacts).not.toHaveProperty("knowledge_branch");
    expect(collected.artifacts.knowledge_rejected).toBe("knowledge-not-knowledge-file:src/x.md");
    expect(docker.stageRuns("publish")[0]!.arguments).not.toContain("--knowledge-bundle");
    expect(manifest.artifacts).not.toHaveProperty("knowledge.bundle");
  });

  it("never publishes a knowledge branch on a shadow run", async () => {
    const { collected } = await knowledgeRun({ ingestKnowledge: accepted }, { shadowMode: true });
    expect(collected.artifacts).not.toHaveProperty("knowledge_branch");
    expect(collected.artifacts.knowledge_rejected).toBe("not-published");
  });

  it("takes the work branch's knowledge paths from ingest and removes the agent's own claims", async () => {
    const { collected } = await knowledgeRun({
      requestKnowledge: { ...knowledge, enabled: false },
      knowledgeBundle: false,
      agentArtifacts: { knowledge_paths_touched: '["README.md"]', knowledge_files: "[]" },
      ingestKnowledge: { touched_paths: ["CLAUDE.md", "src/x.ts", ".claude/x.md"] },
    });
    expect(collected.artifacts.knowledge_paths_touched).toBe('["CLAUDE.md"]');
    expect(collected.artifacts).not.toHaveProperty("knowledge_files");
  });
});

describe("StagedDockerRunner follow-up runs", () => {
  it("publishes onto the pull request branch only if the remote is still at the pinned head", async () => {
    const { launcher, docker, requestPath } = await fixture({ followUp: { headSha: BASE } });

    expect(await launcher.collect(await launcher.launch(requestPath))).toMatchObject({ status: "succeeded" });

    const publish = docker.stageRuns("publish")[0]!.arguments;
    expect(publish).toEqual(expect.arrayContaining(["--expected-tip", TIP, "--expected-remote-tip", BASE, "--branch", "aidd/issue-1"]));
  });

  it("refuses to launch when the prepared base is not the pinned pull request head", async () => {
    const { launcher, requestPath } = await fixture({ followUp: { headSha: "d".repeat(40) } });

    await expect(launcher.launch(requestPath)).rejects.toThrow("pull request head");
  });

  it("never publishes a blocked follow-up, even with an accepted bundle", async () => {
    const { launcher, docker, requestPath } = await fixture({ followUp: { headSha: BASE }, behavior: { resultStatus: "blocked" } });

    expect(await launcher.collect(await launcher.launch(requestPath))).toMatchObject({ status: "blocked" });
    expect(docker.stageRuns("publish")).toEqual([]);
  });

  it("starts no publish stage for a no_changes result", async () => {
    const { launcher, docker, requestPath } = await fixture({ followUp: { headSha: BASE }, behavior: { omitBundle: true, resultStatus: "no_changes" } });

    expect(await launcher.collect(await launcher.launch(requestPath))).toMatchObject({ status: "no_changes" });
    expect(docker.stageRuns("ingest")).toHaveLength(1);
    expect(docker.stageRuns("publish")).toEqual([]);
  });

  it("passes no expected remote tip for an Issue run", async () => {
    const { launcher, docker, requestPath } = await fixture();
    await launcher.collect(await launcher.launch(requestPath));
    expect(docker.stageRuns("publish")[0]!.arguments).not.toContain("--expected-remote-tip");
  });
});

describe("StagedDockerRunner bundle and volume sizing", () => {
  it("passes the bundle size cap to the ingest stage, separately from the per-file cap", async () => {
    const { launcher, docker, requestPath } = await fixture({ limits: { maxBundleBytes: 300 * 1024 * 1024 } });

    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    const ingest = docker.stageRuns("ingest")[0]!.arguments;
    expect(ingest).toEqual(expect.arrayContaining(["--max-bundle-bytes", String(300 * 1024 * 1024)]));
    expect(ingest).toEqual(expect.arrayContaining(["--max-file-bytes", String(64 * 1024 * 1024)]));
  });

  it("constructs with an output volume too small for the caps, so status and reconcile stay available", async () => {
    // Composition runs for every command. The size relation is a dispatch gate (assertOutputSize),
    // not a constructor check, so an existing explicit output_size does not stop recovery.
    await expect(fixture({ limits: { outputSize: "256m", maxBundleBytes: 512 * 1024 * 1024 } })).resolves.toBeDefined();
  });
});

describe("StagedDockerRunner failures before and after the agent stage", () => {
  it.each([
    ["the run volume cannot be created", { volumeCreateFails: true }],
    ["a run holder cannot start", { holderStartFails: true }],
    ["the egress proxy cannot start", { proxyStartFails: true }],
    ["the seed stage exits non-zero", { seedExitCode: 1 }],
  ])("returns a retryable failure, not a block, when %s before the agent starts", async (_, behavior) => {
    const { launcher, docker, requestPath, artifactDirectory } = await fixture({ behavior });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as { status: string; artifacts: Record<string, string> };

    expect(collected.status).toBe("failed");
    expect(collected.artifacts).toMatchObject({ failure_kind: "retryable_external", total_cost: "0" });
    expect(docker.stageRuns("agent")).toHaveLength(0);
    await expect(stat(join(artifactDirectory, "result.json"))).resolves.toBeDefined();
  });

  it("keeps the underlying cause and its stderr tail in a retryable pre-agent failure", async () => {
    const { launcher, requestPath } = await fixture({
      behavior: { depsExitCode: 1, depsStderr: "npm ERR! 404 Not Found - GET https://registry.example.test/pkg-x" },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as { status: string; artifacts: Record<string, string> };

    expect(collected.artifacts).toMatchObject({ failure_kind: "retryable_external" });
    expect(collected.artifacts.message).toContain("Dependency stage failed with exit 1");
    expect(collected.artifacts.message).toContain("npm ERR! 404 Not Found");
  });

  it.each([
    ["the seed stage", { seedExitCode: 1, seedStderr: `fetch refused ${MODEL_SECRET}` }, MODEL_SECRET],
    ["the deps stage", { depsExitCode: 1, depsStderr: `install echoed ${MODEL_SECRET}` }, MODEL_SECRET],
  ])("never puts a credential into the retryable message when %s prints one", async (_, behavior, secret) => {
    const { launcher, requestPath } = await fixture({ behavior });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as { artifacts: Record<string, string> };

    expect(collected.artifacts.failure_kind).toBe("retryable_external");
    expect(collected.artifacts.message).toContain("failed");
    expect(collected.artifacts.message).not.toContain(secret);
    expect(JSON.stringify(collected)).not.toContain(secret);
  });

  it("ends a failed ingest stage after the agent has run as a failed result, with the exit code in its message", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { ingestExitCode: 2 } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("Ingest stage failed with exit 2");
  });

  it("names the publish refusal code and HTTP status in the failed result, and passes the test remote to the stage", async () => {
    const remote = "https://example.com/aidd-test/repo.git";
    const { launcher, docker, requestPath } = await fixture({
      behavior: {
        publishExitCode: 1,
        publishStdout: `${JSON.stringify({ status: "refused", code: "push-failed", http_status: 404 })}\n`,
      },
      testing: { publishRemote: remote },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("code=push-failed http_status=404");
    const publish = docker.stageRuns("publish")[0]!.arguments;
    expect(publish).toEqual(expect.arrayContaining(["--remote", remote, "--testing-remote", remote]));
    expect(publish).not.toContain("--testing-local-remote");
  });

  it("keeps the container runtime missing a permanent failure even before the agent starts", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { missingRuntime: true } });

    const run = await launcher.launch(requestPath);
    const error = await launcher.collect(run).then(() => undefined, (caught: unknown) => caught);

    expect(isPermanentFailure(error)).toBe(true);
  });
});

const NPM_DEFAULT_SCRIPT = "set -eu\ncd /workspace/repo\nif [ -f package-lock.json ]; then exec npm ci --ignore-scripts --no-audit --no-fund; fi";

describe("StagedDockerRunner deps setup", () => {
  /** Launches one run whose request declares `setup`, and returns the deps stage's docker arguments. */
  async function depsArgumentsFor(setup: RunRequest["setup"]): Promise<readonly string[]> {
    const { launcher, docker, requestPath, request } = await fixture();
    if (setup !== undefined) await writeFile(requestPath, `${JSON.stringify({ ...request, setup })}\n`);
    const run = await launcher.launch(requestPath);
    await launcher.collect(run);
    return docker.stageRuns("deps")[0]!.arguments;
  }

  it("runs the npm default with --ignore-scripts when the request declares no setup", async () => {
    const deps = await depsArgumentsFor(undefined);

    expect(deps.slice(-2)).toEqual(["-c", NPM_DEFAULT_SCRIPT]);
    expect(deps).not.toContain("npm_config_ignore_scripts=true");
  });

  it("runs each declared command in order in the repository, and turns install scripts off", async () => {
    const deps = await depsArgumentsFor({
      commands: ["python3 -m venv .venv", ".venv/bin/pip install -r requirements.txt"],
      allow_install_scripts: false,
      timeout_seconds: 600,
    });

    expect(deps.slice(-5)).toEqual([
      "-c",
      [
        "set -eu",
        "cd /workspace/repo",
        "mkdir -p .git/info && printf '%s\\n' '/.venv/' >> .git/info/exclude",
        "mkdir -p /workspace/cache/go-tmp /workspace/cache/pip",
        'for cmd in "$@"; do sh -c "$cmd"; done',
      ].join("\n"),
      "sh",
      "python3 -m venv .venv",
      ".venv/bin/pip install -r requirements.txt",
    ]);
    expect(deps).toEqual(expect.arrayContaining(["-e", "npm_config_ignore_scripts=true"]));
  });

  it("points the deps and agent stages at the shared caches and venv, and only for a declared setup", async () => {
    const { launcher, docker, requestPath, request } = await fixture();
    await writeFile(requestPath, `${JSON.stringify({ ...request, setup: { commands: ["true"], allow_install_scripts: false, timeout_seconds: 600 } })}\n`);
    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    const shared = [
      "-e", "GOPATH=/workspace/cache/go",
      "-e", "GOMODCACHE=/workspace/cache/go/pkg/mod",
      "-e", "GOCACHE=/workspace/cache/go-build",
      "-e", "GOTMPDIR=/workspace/cache/go-tmp",
      "-e", "PIP_CACHE_DIR=/workspace/cache/pip",
      "-e", "PATH=/usr/local/bin:/usr/bin:/bin:/workspace/repo/.venv/bin",
    ];
    expect(docker.stageRuns("deps")[0]!.arguments).toEqual(expect.arrayContaining(shared));
    const agent = docker.stageRuns("agent")[0]!.arguments;
    expect(agent).toEqual(expect.arrayContaining([...shared, "-e", "GOPROXY=off"]));
    expect(agent).not.toContain("PATH=/usr/local/bin:/usr/bin:/bin");
  });

  it("leaves the shared caches out of the deps and agent stages when no setup is declared", async () => {
    const { launcher, docker, requestPath } = await fixture();
    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    for (const stage of ["deps", "agent"]) {
      const arguments_ = docker.stageRuns(stage)[0]!.arguments;
      expect(arguments_.join("\n")).not.toContain("GOMODCACHE");
      expect(arguments_.join("\n")).not.toContain("PIP_CACHE_DIR");
      expect(arguments_.join("\n")).not.toContain("GOPROXY");
    }
  });

  it("drops the lockfile default when commands are declared", async () => {
    const deps = await depsArgumentsFor({ commands: ["true"], allow_install_scripts: false, timeout_seconds: 600 });

    expect(deps.join("\n")).not.toContain("npm ci");
  });

  it("runs the npm default without --ignore-scripts only when the repository allows install scripts", async () => {
    const deps = await depsArgumentsFor({ commands: [], allow_install_scripts: true, timeout_seconds: 600 });

    expect(deps.slice(-2)).toEqual(["-c", "set -eu\ncd /workspace/repo\nif [ -f package-lock.json ]; then exec npm ci --no-audit --no-fund; fi"]);
    expect(deps).not.toContain("npm_config_ignore_scripts=true");
  });
});

describe("StagedDockerRunner outcome is never changed by the denial record", () => {
  const DENIED_LOG = "1732950000.100 TCP_DENIED/403 evil.example:443\n1732950001.200 TCP_DENIED/403 evil.example:443\n";
  const MAX_FILES = 2000;
  const MAX_BYTES = 64 * 1024 * 1024;

  it("keeps a succeeded publish a success when a proxy log cannot be read, and marks each stage's log unavailable", async () => {
    const { launcher, requestPath, artifactDirectory, docker } = await fixture({ behavior: { proxyLogFails: true } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(docker.stageRuns("publish")).toHaveLength(1);
    expect(collected).toMatchObject({ status: "succeeded", egress_denied_count: 0 });
    expect(collected.artifacts).toMatchObject({ branch: "aidd/issue-1" });
    const record = JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8")) as { logs: unknown };
    expect(record.logs).toEqual([
      { stage: "deps", status: "unavailable" },
      { stage: "agent", status: "unavailable" },
      { stage: "publish", status: "unavailable" },
    ]);
  });

  it("keeps a succeeded run a success when the command runner throws while reading a log", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({ behavior: { proxyLogThrows: true } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "succeeded", egress_denied_count: 0 });
    const record = JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8")) as { logs: Array<{ status: string }> };
    expect(record.logs.every((log) => log.status === "unavailable")).toBe(true);
  });

  it("keeps the denials it read from a capped log, marks the stage truncated, and does not drop the cut line", async () => {
    const cut = `${DENIED_LOG}1732950002.300 TCP_DENIED/403 evil.exa`;
    const { launcher, requestPath, artifactDirectory } = await fixture({ behavior: { proxyLog: cut, proxyLogTruncated: true } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "succeeded", egress_denied_count: 6 });
    const record = JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8")) as {
      logs: Array<{ status: string }>;
      destinations: Array<{ destination: string }>;
    };
    expect(record.logs.every((log) => log.status === "truncated")).toBe(true);
    expect(new Set(record.destinations.map((destination) => destination.destination))).toEqual(new Set(["evil.example:443"]));
  });

  it("refuses an agent manifest that lists the reserved denial artifact name, as a failed result", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { proxyLog: DENIED_LOG, agentDeclaresDenialArtifact: true } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("reserved artifact name egress-denials.json");
  });

  it("overwrites an agent's own egress_denied_count with the count the host read", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({ behavior: { proxyLog: DENIED_LOG, agentClaimsDenialCount: 999 } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "succeeded", egress_denied_count: 6 });
    expect(JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8"))).toMatchObject({ denied_count: 6 });
  });

  it("holds the agent's output to the limits less the denial reserve, so the record always fits after ingest", async () => {
    const { launcher, requestPath, docker } = await fixture();

    const run = await launcher.launch(requestPath);
    await launcher.collect(run);

    const ingest = docker.stageRuns("ingest")[0]!.arguments;
    expect(ingest).toEqual(expect.arrayContaining(["--max-files", String(MAX_FILES - 1)]));
    expect(ingest).toEqual(expect.arrayContaining(["--max-total-bytes", String(MAX_BYTES - 64 * 1024)]));
  });

  it("hands the pinned high-risk paths to ingest and writes ingest's matches into the result, over the agent's claim", async () => {
    const { launcher, requestPath, docker } = await fixture({
      reviewRisk: { mode: "label", high_risk_paths: ["src/auth/**", "**/migrations/**"] },
      behavior: { agentClaimsRiskPathMatches: [], ingestRiskPathMatches: ["src/auth/**"] },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    const ingest = docker.stageRuns("ingest")[0]!.arguments;
    expect(ingest.slice(-4)).toEqual(["--high-risk-path", "src/auth/**", "--high-risk-path", "**/migrations/**"]);
    expect(collected).toMatchObject({ status: "succeeded", risk_path_matches: ["src/auth/**"] });
  });

  it("drops an agent's own risk_path_matches when ingest matched none", async () => {
    const { launcher, requestPath } = await fixture({ behavior: { agentClaimsRiskPathMatches: ["src/auth/**"], ingestRiskPathMatches: [] } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "succeeded", risk_path_matches: [] });
  });

  it("leaves risk_path_matches out when the ingest report has no such field, so the controller treats the paths as high", async () => {
    // A missing field is not "no match": reading it as [] would let a report that skipped the check pass as low risk.
    const { launcher, requestPath } = await fixture({ behavior: { agentClaimsRiskPathMatches: [] } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected.status).toBe("succeeded");
    expect(collected).not.toHaveProperty("risk_path_matches");
  });

  it.each([
    ["a rule the run did not declare", ["infra/**"]],
    ["a non-array", "src/auth/**"],
    ["a repeated rule", ["src/auth/**", "src/auth/**"]],
  ])("fails the run when ingest reports %s as a risk path match", async (_name, matches) => {
    const { launcher, requestPath } = await fixture({
      reviewRisk: { mode: "shadow", high_risk_paths: ["src/auth/**"] },
      behavior: { ingestRiskPathMatches: matches },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed" });
    expect(collected.artifacts.message).toContain("invalid risk path matches");
  });

  it("refuses limits too small to leave room for the denial record, when the runner is built", async () => {
    await expect(fixture({ limits: { maxArtifactFiles: 1 } })).rejects.toThrow("denial record");
  });

  it("clears a partly committed artifact directory before it writes the failed result", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({ behavior: { ingestExitCode: 2 } });
    await writeFile(join(artifactDirectory, "stray.bin"), "left by a failed commit");

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
    const names = await readdir(artifactDirectory);
    expect(names).not.toContain("stray.bin");
    expect(names).toEqual(expect.arrayContaining(["request.json", "result.json", "egress-denials.json"]));
  });

  it("names no absolute host path in the message that reaches the Issue", async () => {
    const { launcher, requestPath } = await fixture({
      behavior: { depsExitCode: 1, depsStderr: "ENOENT: no such file /srv/aidd-cache/npm/_cacache/index" },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected.artifacts.message).toContain("[path]");
    expect(collected.artifacts.message).not.toContain("/srv/aidd-cache");
  });
});

describe("StagedDockerRunner egress denial record", () => {
  const DENIED_LOG = "1732950000.100 TCP_DENIED/403 evil.example:443\n1732950001.200 TCP_DENIED/403 evil.example:443\n";

  it("writes each proxy stage's denials into the run artifacts and counts them on the result", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({ behavior: { proxyLog: DENIED_LOG } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    // deps, agent and publish each run behind their own proxy, and each proxy logged two denials.
    expect(collected).toMatchObject({ status: "succeeded", egress_denied_count: 6 });
    const denials = JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8")) as {
      denied_count: number;
      destinations: Array<{ stage: string; destination: string; count: number }>;
    };
    expect(denials.denied_count).toBe(6);
    expect(denials.destinations.map(({ stage, destination, count }) => ({ stage, destination, count }))).toEqual([
      { stage: "deps", destination: "evil.example:443", count: 2 },
      { stage: "agent", destination: "evil.example:443", count: 2 },
      { stage: "publish", destination: "evil.example:443", count: 2 },
    ]);
    const manifestName = (await readdir(artifactDirectory)).find((name) => /^manifest\.[0-9a-f]{64}\.json$/.test(name));
    const manifest = JSON.parse(await readFile(join(artifactDirectory, manifestName!), "utf8")) as { artifacts: Record<string, string> };
    expect(Object.keys(manifest.artifacts)).toContain("egress-denials.json");
  });

  it("keeps the denial record on a blocked run, where ingest rejected the agent output", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({ behavior: { proxyLog: DENIED_LOG, ingestVerdict: "reject" } });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    // Ingest rejects before publish, so only the deps and agent proxies ran: two proxies, two denials each.
    expect(collected).toMatchObject({ status: "blocked", egress_denied_count: 4 });
    await expect(stat(join(artifactDirectory, "egress-denials.json"))).resolves.toBeDefined();
  });

  it("keeps the denial record when the deps stage fails before the agent, as a retryable infrastructure result", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({
      behavior: { proxyLog: "1732950000.100 TCP_DENIED/403 registry.invalid:443\n", depsExitCode: 1, depsStderr: "npm ERR! network" },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({
      status: "failed",
      egress_denied_count: 1,
      artifacts: { failure_code: "runner_infrastructure", failure_kind: "retryable_external" },
    });
    expect(collected.artifacts.message).toContain("Dependency stage failed with exit 1");
    const record = JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8")) as {
      destinations: Array<{ stage: string; destination: string }>;
    };
    expect(record.destinations).toEqual([expect.objectContaining({ stage: "deps", destination: "registry.invalid:443" })]);
  });

  it("keeps the denial record of every proxy when a permanent stage failure follows the agent, as a failed result", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture({
      behavior: { proxyLog: DENIED_LOG, ingestExitCode: 2 },
    });

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    // The ingest stage failed after deps and agent ran, so both proxies logged two denials each.
    expect(collected).toMatchObject({ status: "failed", egress_denied_count: 4, artifacts: { failure_code: "runner_stage_failed" } });
    expect(collected.artifacts.message).toContain("Ingest stage failed with exit 2");
    const record = JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8")) as {
      destinations: Array<{ stage: string }>;
    };
    expect(record.destinations.map((destination) => destination.stage)).toEqual(["deps", "agent"]);
  });

  it("records zero denials when the proxies logged none, so the artifact states that", async () => {
    const { launcher, requestPath, artifactDirectory } = await fixture();

    const run = await launcher.launch(requestPath);
    const collected = await launcher.collect(run) as RunResult;

    expect(collected).toMatchObject({ status: "succeeded", egress_denied_count: 0 });
    expect(JSON.parse(await readFile(join(artifactDirectory, "egress-denials.json"), "utf8"))).toMatchObject({ denied_count: 0, destinations: [] });
  });
});
