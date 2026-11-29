import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest } from "@aidd-autopilot/contracts";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import {
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
  ExecFileCommandRunner,
} from "../../packages/platform-docker/src/command-runner.js";
import { StagedDockerRunner, type StagedRunnerOptions } from "../../packages/platform-docker/src/index.js";
import {
  createRunNetwork,
  DOCKER_ENABLED,
  expectNothingLeft,
  fakeSecret,
  probe,
  repositoryRoot,
  RUNNER_IMAGE,
  RUNTIME,
  testRunId,
  docker,
} from "./support/harness.js";

// AC-PRIV-001 / AC-PRIV-006. Two kinds of evidence:
//  - direct probes: from a container on a run network, the host paths, the Docker socket, the
//    SSH agent socket, the cloud metadata address and host.docker.internal are absent or refused.
//  - a real staged run with fake secrets. The recording runner keeps the `docker inspect` output
//    of each stage container and the stdin envelope the runner sent, because the stage containers
//    are removed when the run ends. Fake values must never appear in any of them, nor in logs,
//    limits.json or any file the run produced.

const FAKE_IMAGE = "aidd-autopilot-runner:fake-claude-w5";
const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
const MODEL_SECRET = fakeSecret();
const GITHUB_SECRET = fakeSecret();
const HOST_SECRET = fakeSecret();
const FAKE_SSH_SOCKET = "/tmp/aidd-fake-agent.sock";
const REPOSITORY = "owner/repo";

interface Recorded {
  name: string;
  inspect: string;
  logs: string;
}

/** Wraps the real command runner and keeps what each stage exposes before the stage is removed. */
class RecordingRunner implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];
  readonly stages: Recorded[] = [];
  private readonly inner = new ExecFileCommandRunner();

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    const result = await this.inner.run(invocation);
    const nameIndex = invocation.arguments.indexOf("--name");
    if (invocation.arguments[0] === "run" && nameIndex >= 0) {
      const name = invocation.arguments[nameIndex + 1] ?? "";
      const inspect = await this.inner.run({
        command: invocation.command,
        arguments: ["inspect", "--format", "{{json .}}", name],
        environment: invocation.environment,
      });
      const logs = await this.inner.run({
        command: invocation.command,
        arguments: ["logs", name],
        environment: invocation.environment,
      });
      this.stages.push({ name, inspect: inspect.stdout, logs: logs.stdout + logs.stderr });
    }
    return result;
  }
}

describe.skipIf(!DOCKER_ENABLED)("host exposure and credential handling (AC-PRIV-001, AC-PRIV-006)", () => {
  const probeRun = testRunId("hostprobe");
  const stagedRun = testRunId("hostrun");
  const scratch: string[] = [];
  let root = "";
  let recorder = new RecordingRunner();

  beforeAll(async () => {
    await createRunNetwork(probeRun);
    root = await mkdtemp(join(tmpdir(), "aidd-w5-host-"));
    scratch.push(root);
    const built = await docker([
      "build", "-q", "-t", FAKE_IMAGE,
      "--build-arg", `BASE_IMAGE=${RUNNER_IMAGE}`,
      join(repositoryRoot, "tests/docker/fixtures/fake-claude"),
    ]);
    expect(built.exitCode, built.stderr).toBe(0);
  }, 900_000);

  afterAll(async () => {
    await expectNothingLeft(stagedRun);
    await expectNothingLeft(probeRun);
    await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  }, 600_000);

  describe("direct probes from a container on a run network", () => {
    it("cannot see the host home, /Users, or the Docker socket", async () => {
      const home = homedir();
      const result = await probe(probeRun, [
        "test -e /Users; echo users=$?",
        `test -e '${home}'; echo home=$?`,
        "test -S /var/run/docker.sock; echo sock=$?",
        "test -e /root/.ssh; echo ssh=$?",
      ].join("\n"));
      expect(result.stdout).toContain("users=1");
      expect(result.stdout).toContain("home=1");
      expect(result.stdout).toContain("sock=1");
      expect(result.stdout).toContain("ssh=1");
    });

    it("has no SSH agent socket, even when the host process sets one", async () => {
      // The host environment carries a fake SSH_AUTH_SOCK. The container must not receive it.
      const result = await probe(probeRun, "echo \"ssh=[${SSH_AUTH_SOCK-unset}]\"; test -S \"${SSH_AUTH_SOCK-/nonexistent}\"; echo sock=$?");
      expect(result.stdout).toContain("ssh=[unset]");
      expect(result.stdout).toContain("sock=1");
    });

    it("cannot connect to the cloud metadata address or resolve host.docker.internal", async () => {
      const result = await probe(probeRun, [
        "timeout 5 bash -c 'exec 3<>/dev/tcp/169.254.169.254/80'; echo metadata=$?",
        "getent hosts host.docker.internal; echo alias=$?",
      ].join("\n"));
      expect(result.stdout).toMatch(/metadata=(?!0)\d+/);
      expect(result.stdout).toMatch(/alias=(?!0)\d+/);
    });
  });

  describe("staged run with fake secrets", () => {
    it("runs every stage without leaking a fake secret into any container record or file", async () => {
      const prepared = await prepareSource();
      const artifactDirectory = join(root, "artifacts", stagedRun);
      await mkdir(artifactDirectory, { recursive: true });
      const request: RunRequest = {
        schema_version: 1,
        run_id: stagedRun,
        task: { provider: "github", repository: REPOSITORY, issue_number: 1 },
        issue_context: { title: "Host exposure", body: "Fictional run", comments: [] },
        workflow: { id: "aidd", version: "1" },
        limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
        workspace: { branch: `aidd/owner-repo-1-${stagedRun}`, artifact_dir: artifactDirectory, working_dir: prepared.directory },
      };
      const requestPath = join(artifactDirectory, "request.json");
      await writeFile(requestPath, `${JSON.stringify(request)}\n`);

      // The host process has a fake SSH agent socket and a fake host secret in its environment.
      const environment = { ...process.env, SSH_AUTH_SOCK: FAKE_SSH_SOCKET, AIDD_FAKE_HOST_SECRET: HOST_SECRET };
      recorder = new RecordingRunner();
      const launcher = new StagedDockerRunner(stagedOptions(environment));
      const launched = await launcher.launch(requestPath);
      const collected = await launcher.collect(launched) as { status: string };
      await launcher.cleanup(launched);

      expect(collected.status).toBe("succeeded");

      // Positive control: every stage container was observed before removal.
      const names = recorder.stages.map((stage) => stage.name);
      for (const stage of ["seed", "deps", "agent", "ingest", "publish"]) {
        expect(names.some((name) => name.endsWith(`-${stage}`)), stage).toBe(true);
      }

      // docker inspect (Config.Env, Args, Labels, HostConfig, Mounts) and logs of every stage.
      for (const stage of recorder.stages) {
        for (const secret of [MODEL_SECRET, GITHUB_SECRET, HOST_SECRET]) {
          expect(stage.inspect, stage.name).not.toContain(secret);
          expect(stage.logs, stage.name).not.toContain(secret);
        }
        expect(stage.inspect, stage.name).not.toContain(FAKE_SSH_SOCKET);
        expect(stage.inspect, stage.name).not.toContain("docker.sock");
        // Host paths enter only as bind mounts of this run's own prepared directory: never the
        // home directory or anything outside the run, and read-only except the ingest quarantine
        // and this test's local bare remote (the test-only publish target, unused in production).
        const mounts = (JSON.parse(stage.inspect) as { Mounts: { Type: string; Source: string; RW: boolean }[] }).Mounts;
        for (const mount of mounts.filter((entry) => entry.Type === "bind")) {
          expect(mount.Source, stage.name).not.toBe(homedir());
          expect(mount.Source.startsWith(`${root}/`), `${stage.name} ${mount.Source}`).toBe(true);
          const writable = stage.name.endsWith("-ingest") || (stage.name.endsWith("-publish") && mount.Source === join(root, "remote.git"));
          if (!writable) expect(mount.RW, `${stage.name} ${mount.Source}`).toBe(false);
        }
      }

      // Each credential is sent on stdin to the one stage that needs it.
      const agentInput = inputOf("-agent");
      const publishInput = inputOf("-publish");
      expect(agentInput).toContain(MODEL_SECRET);
      expect(agentInput).not.toContain(GITHUB_SECRET);
      expect(publishInput).toContain(GITHUB_SECRET);
      expect(publishInput).not.toContain(MODEL_SECRET);
      const deps = recorder.stages.find((stage) => stage.name.endsWith("-deps"));
      expect(deps?.inspect ?? "").not.toContain(MODEL_SECRET);
      expect(deps?.inspect ?? "").not.toContain(GITHUB_SECRET);

      // limits.json, the artifacts, and the quarantine of this run contain no fake value.
      for (const file of await listFiles(root)) {
        const text = await readFile(file, "utf8").catch(() => "");
        for (const secret of [MODEL_SECRET, GITHUB_SECRET, HOST_SECRET]) {
          expect(text, file).not.toContain(secret);
        }
      }
      const limits = JSON.parse(await readFile(join(prepared.directory, "limits.json"), "utf8")) as Record<string, unknown>;
      expect(JSON.stringify(limits)).not.toMatch(/"Env"/);
    }, 900_000);

    function inputOf(stageSuffix: string): string {
      const invocation = recorder.invocations.find((candidate) => {
        const nameIndex = candidate.arguments.indexOf("--name");
        return candidate.arguments[0] === "run" && nameIndex >= 0
          && String(candidate.arguments[nameIndex + 1]).endsWith(stageSuffix);
      });
      expect(invocation, stageSuffix).toBeDefined();
      return invocation?.input ?? "";
    }
  });

  async function prepareSource(): Promise<{ directory: string }> {
    const remote = join(root, "remote.git");
    const source = join(root, "source");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["init", "-q", "-b", "main", source]);
    execFileSync("git", ["-c", "user.email=w5@example.invalid", "-c", "user.name=W5", "commit", "--allow-empty", "-q", "-m", "base"], { cwd: source });
    execFileSync("git", ["push", "-q", remote, "main"], { cwd: source });
    const prepared = await prepareBaseBundle({
      repositoryDirectory: source,
      remote,
      repository: REPOSITORY,
      target: join(root, "prepared", stagedRun),
    });
    return { directory: prepared.directory };
  }

  function stagedOptions(environment: NodeJS.ProcessEnv): StagedRunnerOptions {
    return {
      image: FAKE_IMAGE,
      proxyImage: PROXY_IMAGE,
      runtime: RUNTIME,
      artifactRoot: join(root, "artifacts"),
      egress: { deps: ["registry.npmjs.org"], agent: ["api.anthropic.com"], publish: ["github.com"] },
      limits: {
        cpus: 1, memory: "1g", pidsLimit: 256, workspaceSize: "256m", tmpSize: "64m", outputSize: "768m",
        maxArtifactBytes: 16 * 1024 * 1024, maxBundleBytes: 512 * 1024 * 1024, maxArtifactFiles: 100, ingestTimeoutSeconds: 60,
      },
      modelToken: MODEL_SECRET,
      modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN",
      runnerGitHubCredential: async () => ({ token: GITHUB_SECRET, expires_at: "2099-01-01T00:00:00Z" }),
      revokeRunnerGitHubCredential: async () => undefined,
      commandRunner: recorder,
      environment,
      testing: { localPublishRemote: join(root, "remote.git") },
    };
  }
});

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path));
    else if (entry.isFile() && (await stat(path)).size < 16 * 1024 * 1024) files.push(path);
  }
  return files;
}
