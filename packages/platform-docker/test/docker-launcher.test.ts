import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  DockerRunnerLauncher,
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
} from "../src/docker-launcher.js";
import { EgressProxy } from "../src/egress-proxy.js";

const temporaryDirectories: string[] = [];
const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("DockerRunnerLauncher", () => {
  it("starts the runner on the internal network with value-less secret environment names", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "container-1\n", stderr: "" }]);
    const environment = {
      PATH: "/usr/bin:/bin",
      AIDD_RUNNER_GITHUB_TOKEN: "github-secret-value",
      AIDD_RUNNER_MODEL_TOKEN: "model-secret-value",
      UNRELATED_SECRET: "must-not-be-forwarded",
    };
    const launcher = new DockerRunnerLauncher({
      commandRunner: commands,
      egressProxy: { ensure: async () => undefined },
      image: "aidd-autopilot-runner@sha256:abc",
      targetWorkDirectory: fixture.workingDirectory,
      environment,
    });

    await expect(launcher.launch(fixture.requestPath)).resolves.toEqual({ run_id: "run-42" });

    const invocation = commands.invocations[0];
    expect(invocation?.command).toBe("docker");
    expect(invocation?.arguments).toContain("--network");
    expect(invocation?.arguments).toContain("aidd-autopilot-egress");
    expect(invocation?.arguments).toContain("-e");
    expect(invocation?.arguments).toContain("GH_TOKEN");
    expect(invocation?.arguments).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(invocation?.arguments).not.toContain(environment.AIDD_RUNNER_GITHUB_TOKEN);
    expect(invocation?.arguments).not.toContain(environment.AIDD_RUNNER_MODEL_TOKEN);
    expect(invocation?.environment).toEqual({
      PATH: "/usr/bin:/bin",
      GH_TOKEN: environment.AIDD_RUNNER_GITHUB_TOKEN,
      CLAUDE_CODE_OAUTH_TOKEN: environment.AIDD_RUNNER_MODEL_TOKEN,
    });
  });

  it("mounts only the run artifact directory and configured target work directory", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "container-1\n", stderr: "" }]);
    const launcher = launcherFor(fixture, commands);

    await launcher.launch(fixture.requestPath);

    const arguments_ = commands.invocations[0]?.arguments ?? [];
    const mounts = arguments_
      .map((argument, index) => argument === "--mount" ? arguments_[index + 1] : undefined)
      .filter((argument): argument is string => argument !== undefined);
    expect(mounts).toEqual([
      `type=bind,source=${fixture.artifactDirectory},target=${fixture.artifactDirectory}`,
      `type=bind,source=${fixture.workingDirectory},target=${fixture.workingDirectory}`,
    ]);
  });

  it("waits for the launched container and returns its artifact result", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      { exitCode: 0, stdout: "0\n", stderr: "" },
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
    ]);
    const launcher = launcherFor(fixture, commands);
    const result = runResult();
    await writeFile(join(fixture.artifactDirectory, "result.json"), `${JSON.stringify(result)}\n`);
    const run = await launcher.launch(fixture.requestPath);

    await expect(launcher.collect(run)).resolves.toEqual(result);
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_.slice(0, 2))).toEqual([
      ["run", "-d"],
      ["wait", "container-1"],
      ["rm", "-f"],
    ]);
  });

  it("recovers the container and result path after a controller restart", async () => {
    const fixture = await writeRequest();
    const result = runResult();
    await writeFile(join(fixture.artifactDirectory, "result.json"), `${JSON.stringify(result)}\n`);
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      {
        exitCode: 0,
        stdout: `run-42\n${join(fixture.artifactDirectory, "result.json")}\n`,
        stderr: "",
      },
      { exitCode: 0, stdout: "0\n", stderr: "" },
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
    ]);
    await launcherFor(fixture, commands).launch(fixture.requestPath);
    const restartedLauncher = launcherFor(fixture, commands);

    await expect(restartedLauncher.collect({ run_id: "run-42" })).resolves.toEqual(result);

    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_[0])).toEqual([
      "run",
      "inspect",
      "wait",
      "rm",
    ]);
  });

  it("fails closed before launching when a runner secret is absent", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner();
    const launcher = new DockerRunnerLauncher({
      commandRunner: commands,
      egressProxy: { ensure: async () => undefined },
      image: "aidd-autopilot-runner@sha256:abc",
      targetWorkDirectory: fixture.workingDirectory,
      environment: { PATH: "/usr/bin:/bin", AIDD_RUNNER_GITHUB_TOKEN: "github-token" },
    });

    await expect(launcher.launch(fixture.requestPath)).rejects.toThrow("runner credential");
    expect(commands.invocations).toEqual([]);
  });
});

describe("EgressProxy", () => {
  it("creates an internal network and a default-deny proxy for the configured allowlist", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 1, stdout: "", stderr: "not found" },
      { exitCode: 0, stdout: "network-id", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "not found" },
      { exitCode: 0, stdout: "proxy-id", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const proxy = new EgressProxy({
      commandRunner: commands,
      domains: ["api.github.com", "api.anthropic.com"],
      image: "aidd-autopilot-proxy@sha256:def",
    });

    await proxy.ensure();

    expect(commands.invocations[1]?.arguments).toEqual([
      "network", "create", "--internal", "aidd-autopilot-egress",
    ]);
    expect(commands.invocations[3]?.arguments).toEqual(expect.arrayContaining([
      "run", "-d", "--name", "aidd-autopilot-proxy", "--restart", "unless-stopped",
      "-e", "AP_EGRESS_DOMAINS=api.anthropic.com api.github.com",
      "aidd-autopilot-proxy@sha256:def",
    ]));
    expect(commands.invocations[4]?.arguments).toEqual([
      "network", "connect", "aidd-autopilot-egress", "aidd-autopilot-proxy",
    ]);
  });
});

describe("reproducible image build", () => {
  it("tags the lock-derived image and records the built image digest for the controller", async () => {
    const root = await mkdtemp(join(tmpdir(), "aidd-build-image-"));
    temporaryDirectories.push(root);
    const fakeBin = join(root, "bin");
    await mkdir(fakeBin);
    const dockerLog = join(root, "docker.log");
    const npmLog = join(root, "npm.log");
    const controllerConfig = join(root, "controller.json");
    await writeFile(controllerConfig, "{}\n");
    await writeExecutable(join(fakeBin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2 $3" = "image inspect --format" ]; then
  printf '%s\\n' 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
fi
if [ "$1 $2 $3" = "run --rm --entrypoint" ]; then
  printf '%s\\n' 'aidd@aidd superpowers@superpowers-marketplace'
fi
`);
    await writeExecutable(join(fakeBin, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_NPM_LOG"
`);

    await execute(join(repositoryRoot, "scripts/build-image.sh"), {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      FAKE_DOCKER_LOG: dockerLog,
      FAKE_NPM_LOG: npmLog,
      AP_CONTROLLER_CONFIG: controllerConfig,
    });

    const config = JSON.parse(await readFile(controllerConfig, "utf8")) as Record<string, unknown>;
    expect(config.runner_image_digest).toBe("sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(await readFile(dockerLog, "utf8")).toContain(
      "tag aidd-autopilot-runner:latest aidd-autopilot-runner:sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(await readFile(dockerLog, "utf8")).toContain(
      "run --rm --entrypoint claude aidd-autopilot-runner:latest plugin list",
    );
  });
});

function launcherFor(
  fixture: Awaited<ReturnType<typeof writeRequest>>,
  commandRunner: CommandRunner,
): DockerRunnerLauncher {
  return new DockerRunnerLauncher({
    commandRunner,
    egressProxy: { ensure: async () => undefined },
    image: "aidd-autopilot-runner@sha256:abc",
    targetWorkDirectory: fixture.workingDirectory,
    environment: {
      PATH: "/usr/bin:/bin",
      AIDD_RUNNER_GITHUB_TOKEN: "github-secret-value",
      AIDD_RUNNER_MODEL_TOKEN: "model-secret-value",
    },
  });
}

async function writeRequest() {
  const root = await mkdtemp(join(tmpdir(), "aidd-docker-launcher-"));
  temporaryDirectories.push(root);
  const artifactDirectory = join(root, "artifacts");
  const workingDirectory = join(root, "target");
  await mkdir(artifactDirectory);
  await mkdir(workingDirectory);
  const requestPath = join(artifactDirectory, "request.json");
  const request: RunRequest = {
    schema_version: 1,
    run_id: "run-42",
    task: { provider: "github", repository: "acme/widgets", issue_number: 42 },
    issue_context: { title: "Widget", body: "Fix it", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 600, max_attempts: 2 },
    workspace: {
      branch: "aidd/issue-42",
      artifact_dir: artifactDirectory,
      working_dir: workingDirectory,
    },
  };
  await writeFile(requestPath, `${JSON.stringify(request)}\n`);
  expect(JSON.parse(await readFile(requestPath, "utf8"))).toEqual(request);
  return { artifactDirectory, workingDirectory, requestPath };
}

function runResult(): RunResult {
  return {
    schema_version: 1,
    run_id: "run-42",
    status: "succeeded",
    finished_at: "2026-08-01T00:00:00.000Z",
    artifacts: { branch: "aidd/issue-42" },
  };
}

class FakeCommandRunner implements CommandRunner {
  readonly invocations: CommandInvocation[] = [];

  constructor(private readonly results: CommandResult[] = []) {}

  async run(invocation: CommandInvocation): Promise<CommandResult> {
    this.invocations.push(invocation);
    return this.results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
  }
}

async function writeExecutable(path: string, contents: string): Promise<void> {
  await writeFile(path, contents);
  await chmod(path, 0o700);
}

function execute(path: string, environment: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolveExecution, rejectExecution) => {
    execFile(path, { env: environment }, (error) => error === null ? resolveExecution() : rejectExecution(error));
  });
}
