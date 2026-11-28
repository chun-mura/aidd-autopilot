import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  DockerRunnerLauncher,
  GitBranchBroker,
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
  it("starts the root coordinator without exposing the broker GitHub token to the model container", async () => {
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
    expect(invocation?.arguments).toEqual(expect.arrayContaining(["--user", "0:0"]));
    expect(invocation?.arguments).not.toContain("GH_TOKEN");
    expect(invocation?.arguments).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(invocation?.arguments).not.toContain(environment.AIDD_RUNNER_GITHUB_TOKEN);
    expect(invocation?.arguments).not.toContain(environment.AIDD_RUNNER_MODEL_TOKEN);
    expect(invocation?.environment).toEqual({
      PATH: "/usr/bin:/bin",
      CLAUDE_CODE_OAUTH_TOKEN: environment.AIDD_RUNNER_MODEL_TOKEN,
      AIDD_RUNNER_ARTIFACT_DIR: "/run/aidd-output",
      AIDD_RUNNER_WORKFLOW_UID: "1000",
      AIDD_RUNNER_WORKFLOW_GID: "1000",
    });
  });

  it("uses Docker's default network only after composition selects acknowledged open egress", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "container-1\n", stderr: "" }]);
    let proxyEnsures = 0;
    const launcher = new DockerRunnerLauncher({
      commandRunner: commands,
      egressProxy: { ensure: async () => { proxyEnsures += 1; } },
      egressMode: "open",
      image: "aidd-autopilot-runner@sha256:abc",
      targetWorkDirectory: fixture.workingDirectory,
      environment: {
        PATH: "/usr/bin:/bin",
        AIDD_RUNNER_GITHUB_TOKEN: "github-secret-value",
        AIDD_RUNNER_MODEL_TOKEN: "model-secret-value",
      },
    });

    await launcher.launch(fixture.requestPath);

    const arguments_ = commands.invocations[0]?.arguments ?? [];
    expect(proxyEnsures).toBe(0);
    expect(arguments_).not.toContain("--network");
    expect(arguments_).not.toContain("HTTP_PROXY=http://aidd-autopilot-proxy:3128");
    expect(arguments_).not.toContain("HTTPS_PROXY=http://aidd-autopilot-proxy:3128");
  });

  it("removes branch-push credentials while preserving model credentials in shadow mode", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "container-1\n", stderr: "" }]);
    const launcher = new DockerRunnerLauncher({
      commandRunner: commands,
      egressProxy: { ensure: async () => undefined },
      shadowMode: true,
      image: "aidd-autopilot-runner@sha256:abc",
      targetWorkDirectory: fixture.workingDirectory,
      environment: {
        PATH: "/usr/bin:/bin",
        AIDD_RUNNER_MODEL_TOKEN: "model-secret-value",
      },
    });

    await launcher.launch(fixture.requestPath);

    const invocation = commands.invocations[0]!;
    expect(invocation.arguments).not.toContain("GH_TOKEN");
    expect(invocation.arguments).toContain("AIDD_AUTOPILOT_SHADOW");
    expect(invocation.environment).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: "model-secret-value",
      AIDD_AUTOPILOT_SHADOW: "1",
    });
  });

  it("uses a read-only request bind and root-only tmpfs instead of exposing host artifacts", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([{ exitCode: 0, stdout: "container-1\n", stderr: "" }]);
    const launcher = launcherFor(fixture, commands);

    await launcher.launch(fixture.requestPath);

    const arguments_ = commands.invocations[0]?.arguments ?? [];
    const mounts = arguments_
      .map((argument, index) => argument === "--mount" ? arguments_[index + 1] : undefined)
      .filter((argument): argument is string => argument !== undefined);
    expect(mounts).toEqual([
      `type=bind,source=${fixture.requestPath},target=/run/aidd-input/request.json,readonly`,
      `type=bind,source=${fixture.workingDirectory},target=${fixture.workingDirectory}`,
    ]);
    expect(arguments_).toEqual(expect.arrayContaining([
      "--tmpfs", "/run/aidd-output:rw,noexec,nosuid,nodev,mode=0700,uid=0,gid=0",
    ]));
    expect(mounts.some((mount) => mount.includes(fixture.artifactDirectory) && !mount.includes("request.json"))).toBe(false);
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
    await writeArtifactBundle(fixture.artifactDirectory, result);
    const run = await launcher.launch(fixture.requestPath);

    await expect(launcher.collect(run)).resolves.toEqual({
      ...result,
      manifest: { file: expect.stringMatching(/^manifest\.[0-9a-f]{64}\.json$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_.slice(0, 2))).toEqual([
      ["run", "-d"],
      ["wait", "container-1"],
    ]);

    await launcher.cleanup(run);
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_.slice(0, 2))).toEqual([
      ["run", "-d"],
      ["wait", "container-1"],
      ["rm", "-f"],
    ]);
  });

  it("recovers the container and result path after a controller restart", async () => {
    const fixture = await writeRequest();
    const result = runResult();
    await writeArtifactBundle(fixture.artifactDirectory, result);
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      {
        exitCode: 0,
        stdout: `run-42\n${fixture.artifactDirectory}\n`,
        stderr: "",
      },
      { exitCode: 0, stdout: "0\n", stderr: "" },
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
    ]);
    await launcherFor(fixture, commands).launch(fixture.requestPath);
    const restartedLauncher = launcherFor(fixture, commands);

    await expect(restartedLauncher.collect({ run_id: "run-42" })).resolves.toEqual({
      ...result,
      manifest: { file: expect.stringMatching(/^manifest\.[0-9a-f]{64}\.json$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_.includes("commit") ? "commit" : arguments_[0])).toEqual([
      "run",
      "inspect",
      "wait",
    ]);

    await restartedLauncher.cleanup({ run_id: "run-42" });
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_[0])).toEqual([
      "run",
      "inspect",
      "wait",
      "rm",
    ]);
  });

  it("keeps the container recoverable when Docker wait fails", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "daemon unavailable" },
    ]);
    const launcher = launcherFor(fixture, commands);
    const run = await launcher.launch(fixture.requestPath);

    await expect(launcher.collect(run)).rejects.toThrow("wait for the runner");
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_[0])).toEqual(["run", "wait"]);
  });

  it("rejects a nonzero runner process status even when a result file exists", async () => {
    const fixture = await writeRequest();
    await writeFile(join(fixture.artifactDirectory, "result.json"), `${JSON.stringify(runResult())}\n`);
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      { exitCode: 0, stdout: "3\n", stderr: "" },
    ]);
    const launcher = launcherFor(fixture, commands);
    const run = await launcher.launch(fixture.requestPath);

    await expect(launcher.collect(run)).rejects.toThrow("nonzero status 3");
  });

  it("treats cleanup as complete when the runner container was already removed", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "Error: No such object: aidd-autopilot-run-42" },
    ]);
    const launcher = launcherFor(fixture, commands);
    const run = await launcher.launch(fixture.requestPath);

    await launcher.cleanup(run);
    await expect(launcher.cleanup(run)).resolves.toBeUndefined();
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_[0])).toEqual([
      "run",
      "rm",
      "inspect",
    ]);
  });

  it("forgets a cached runner when Docker reports it was already removed", async () => {
    const fixture = await writeRequest();
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "container-1\n", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "Error: No such container: container-1" },
    ]);
    const launcher = launcherFor(fixture, commands);
    const run = await launcher.launch(fixture.requestPath);

    await expect(launcher.cleanup(run)).resolves.toBeUndefined();
    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_[0])).toEqual(["run", "rm"]);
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

    await expect(launcher.launch(fixture.requestPath)).rejects.toThrow("credentials");
    expect(commands.invocations).toEqual([]);
  });
});

describe("GitBranchBroker", () => {
  it("publishes only the verified requested refspec without placing the token in argv", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "git@github.com:acme/widgets.git\n", stderr: "" },
      { exitCode: 0, stdout: "aidd/issue-42\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "abc123\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const broker = new GitBranchBroker({ token: "broker-secret", commandRunner: commands });
    const fixture = await writeRequest();
    const request = JSON.parse(await readFile(fixture.requestPath, "utf8")) as RunRequest;

    await broker.publish(request, { ...runResult(), artifacts: { ...runResult().artifacts, branch: request.workspace.branch } });

    const push = commands.invocations.at(-1)!;
    expect(push.arguments).toEqual([
      "push", "https://github.com/acme/widgets.git",
      "refs/heads/aidd/issue-42:refs/heads/aidd/issue-42",
    ]);
    expect(push.arguments.join(" ")).not.toContain("broker-secret");
    expect(push.environment).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_VALUE_4: expect.stringContaining("Basic "),
    });
    expect(commands.invocations.find(({ arguments: arguments_ }) => arguments_[0] === "bundle")?.environment)
      .not.toEqual(expect.objectContaining({ GIT_CONFIG_VALUE_4: expect.stringContaining("Basic ") }));
  });

  it("writes a broker-owned recovery patch without executing model-controlled commit hooks", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "https://github.com/acme/widgets.git\n", stderr: "" },
      { exitCode: 0, stdout: "aidd/issue-42\n", stderr: "" },
      { exitCode: 0, stdout: " M src/change.ts\n", stderr: "" },
      { exitCode: 0, stdout: "diff --git a/src/change.ts b/src/change.ts\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "abc123\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const broker = new GitBranchBroker({ token: "broker-secret", commandRunner: commands });
    const fixture = await writeRequest();
    const request = JSON.parse(await readFile(fixture.requestPath, "utf8")) as RunRequest;

    await broker.publish(request, {
      ...runResult(), status: "blocked", artifacts: { failure_code: "verification_failed" },
    });

    expect(commands.invocations.some(({ arguments: arguments_ }) => arguments_.includes("commit"))).toBe(false);
    await expect(readFile(join(fixture.artifactDirectory, "..", "recovery", "run-42", "workspace.patch"), "utf8"))
      .resolves.toContain("src/change.ts");
  });
});

describe("EgressProxy", () => {
  it("fails closed when the existing egress network is not internal", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "false\n", stderr: "" },
    ]);
    const proxy = new EgressProxy({
      commandRunner: commands,
      domains: ["api.github.com"],
      image: "aidd-autopilot-proxy@sha256:def",
    });

    await expect(proxy.ensure()).rejects.toThrow("not internal");
    expect(commands.invocations).toHaveLength(1);
  });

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

  it("replaces a running proxy when its image does not match the intended image", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "true\n", stderr: "" },
      {
        exitCode: 0,
        stdout: [
          "true",
          "image=proxy@sha256:expected",
          "image_id=sha256:wrong",
          "privileged=false",
          "cap_drop=ALL",
          "security_opt=no-new-privileges",
          "network=aidd-autopilot-egress",
          "AP_EGRESS_DOMAINS=api.github.com",
        ].join("\n"),
        stderr: "",
      },
      { exitCode: 0, stdout: "sha256:expected\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "proxy-id\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const proxy = new EgressProxy({
      commandRunner: commands,
      domains: ["api.github.com"],
      image: "proxy@sha256:expected",
    });

    await proxy.ensure();

    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_[0])).toEqual([
      "network", "inspect", "image", "rm", "run", "network",
    ]);
  });

  it("replaces a running proxy when its tagged image was rebuilt", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 0, stdout: "true\n", stderr: "" },
      {
        exitCode: 0,
        stdout: [
          "true",
          "image=aidd-autopilot-proxy:latest",
          "image_id=sha256:old",
          "privileged=false",
          "cap_drop=ALL",
          "security_opt=no-new-privileges",
          "network=aidd-autopilot-egress",
          "AP_EGRESS_DOMAINS=api.github.com",
        ].join("\n"),
        stderr: "",
      },
      { exitCode: 0, stdout: "sha256:new\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "proxy-id\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const proxy = new EgressProxy({
      commandRunner: commands,
      domains: ["api.github.com"],
      image: "aidd-autopilot-proxy:latest",
    });

    await proxy.ensure();

    expect(commands.invocations.map(({ arguments: arguments_ }) => arguments_)).toEqual([
      ["network", "inspect", "--format", "{{.Internal}}", "aidd-autopilot-egress"],
      expect.arrayContaining(["inspect", "--format", expect.any(String), "aidd-autopilot-proxy"]),
      ["image", "inspect", "--format", "{{.Id}}", "aidd-autopilot-proxy:latest"],
      ["rm", "-f", "aidd-autopilot-proxy"],
      expect.arrayContaining(["run", "-d", "--name", "aidd-autopilot-proxy"]),
      ["network", "connect", "aidd-autopilot-egress", "aidd-autopilot-proxy"],
    ]);
  });

  it("runs all proxy maintenance commands with a minimal Docker host environment", async () => {
    const commands = new FakeCommandRunner([
      { exitCode: 1, stdout: "", stderr: "not found" },
      { exitCode: 0, stdout: "network-id", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "not found" },
      { exitCode: 0, stdout: "proxy-id", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const proxy = new EgressProxy({
      commandRunner: commands,
      domains: ["api.github.com"],
      image: "proxy@sha256:expected",
      environment: { PATH: "/usr/bin:/bin", DOCKER_HOST: "unix:///docker.sock", SECRET: "must-not-leak" },
    });

    await proxy.ensure();

    expect(commands.invocations.every((invocation) => invocation.environment?.SECRET === undefined)).toBe(true);
    expect(commands.invocations[0]?.environment).toEqual({
      PATH: "/usr/bin:/bin",
      DOCKER_HOST: "unix:///docker.sock",
    });
  });
});

describe("reproducible image build", () => {
  it("uses the verified vendor root as the Docker build context", async () => {
    const root = await mkdtemp(join(tmpdir(), "aidd-build-context-"));
    temporaryDirectories.push(root);
    const contextRoot = join(root, "context");
    await mkdir(join(contextRoot, "image"), { recursive: true });
    await cp(join(repositoryRoot, "image", "vendor"), join(contextRoot, "image", "vendor"), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await cp(join(repositoryRoot, "image", "Dockerfile"), join(contextRoot, "image", "Dockerfile"));
    const environment = await fakeBuildEnvironment(root);

    await execute(join(repositoryRoot, "scripts/build-image.sh"), {
      ...environment,
      AP_BUILD_CONTEXT: contextRoot,
    });

    expect(await readFile(environment.FAKE_DOCKER_LOG ?? "", "utf8")).toContain(contextRoot);
  });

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
  if [ "$5" = "aidd-autopilot-proxy:latest" ]; then
    printf '%s\\n' 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  else
    printf '%s\\n' 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  fi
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
    expect(config.runner_image).toBe("sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(config.proxy_image).toBe("sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(await readFile(dockerLog, "utf8")).toContain(
      "tag aidd-autopilot-runner:latest aidd-autopilot-runner:sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(await readFile(dockerLog, "utf8")).not.toContain("aidd-autopilot-legacy");
    expect(await readFile(dockerLog, "utf8")).toContain(
      "run --rm --entrypoint claude aidd-autopilot-runner:latest plugin list",
    );
    expect(await readFile(dockerLog, "utf8")).toContain(
      "run --rm --entrypoint test aidd-autopilot-runner:latest -r /opt/assets/prompts/triage.md",
    );
    expect(await readFile(dockerLog, "utf8")).toContain(
      "run --rm --entrypoint test aidd-autopilot-runner:latest ! -w /opt/assets/prompts/triage.md",
    );
    expect(await readFile(dockerLog, "utf8")).toContain(
      "run --rm --entrypoint test aidd-autopilot-runner:latest -r /opt/assets/prompts/review.md",
    );
    expect(await readFile(dockerLog, "utf8")).toContain(
      "run --rm --entrypoint test aidd-autopilot-runner:latest ! -w /opt/assets/prompts",
    );
  });

  it.each([
    ["content", async (vendorRoot: string) => {
      await writeFile(join(vendorRoot, "aidd", "README.md"), "tampered\n");
    }],
    ["line-ending content", async (vendorRoot: string) => {
      const path = join(vendorRoot, "superpowers", "README.md");
      const contents = await readFile(path, "utf8");
      await writeFile(path, contents.replaceAll("\n", "\r\n"));
    }],
    ["file mode", async (vendorRoot: string) => {
      await chmod(join(vendorRoot, "aidd", "README.md"), 0o755);
    }],
    ["symlink target", async (vendorRoot: string) => {
      const path = join(vendorRoot, "superpowers", "AGENTS.md");
      await rm(path);
      await symlink("README.md", path);
    }],
    ["entry type", async (vendorRoot: string) => {
      const path = join(vendorRoot, "aidd", "README.md");
      await rm(path);
      await mkdir(path);
    }],
    ["commit provenance", async (vendorRoot: string) => {
      await writeFile(join(vendorRoot, "provenance", "aidd.commit"), "tree 0000000000000000000000000000000000000000\n");
    }],
  ] as const)("rejects a vendored source with altered %s", async (_kind, tamper) => {
    const root = await mkdtemp(join(tmpdir(), "aidd-vendor-integrity-"));
    temporaryDirectories.push(root);
    const contextRoot = join(root, "context");
    const vendorRoot = join(contextRoot, "image", "vendor");
    await mkdir(join(contextRoot, "image"), { recursive: true });
    await cp(join(repositoryRoot, "image", "vendor"), vendorRoot, {
      recursive: true,
      verbatimSymlinks: true,
    });
    await tamper(vendorRoot);

    await expect(execute(join(repositoryRoot, "scripts/build-image.sh"), {
      ...await fakeBuildEnvironment(root),
      AP_BUILD_CONTEXT: contextRoot,
    })).rejects.toThrow();
  });
});

function launcherFor(
  fixture: Awaited<ReturnType<typeof writeRequest>>,
  commandRunner: CommandRunner,
): DockerRunnerLauncher {
  return new DockerRunnerLauncher({
    commandRunner,
    branchBroker: { publish: async () => undefined },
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

async function writeArtifactBundle(directory: string, value: RunResult): Promise<void> {
  const events = "event\n";
  await writeFile(join(directory, "events.ndjson"), events);
  const manifestContents = `${JSON.stringify({
    schema_version: 1,
    artifacts: { "events.ndjson": createHash("sha256").update(events).digest("hex") },
  })}\n`;
  const sha256 = createHash("sha256").update(manifestContents).digest("hex");
  const file = `manifest.${sha256}.json`;
  await writeFile(join(directory, file), manifestContents);
  await writeFile(join(directory, "result.json"), `${JSON.stringify({ ...value, manifest: { file, sha256 } })}\n`);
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

async function fakeBuildEnvironment(root: string): Promise<NodeJS.ProcessEnv> {
  const fakeBin = join(root, "bin");
  await mkdir(fakeBin);
  const dockerLog = join(root, "docker.log");
  const npmLog = join(root, "npm.log");
  await writeExecutable(join(fakeBin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2 $3" = "image inspect --format" ]; then
  if [ "$5" = "aidd-autopilot-proxy:latest" ]; then
    printf '%s\\n' 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  else
    printf '%s\\n' 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  fi
fi
if [ "$1 $2 $3" = "run --rm --entrypoint" ]; then
  printf '%s\\n' 'aidd@aidd superpowers@superpowers-marketplace'
fi
`);
  await writeExecutable(join(fakeBin, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_NPM_LOG"
`);
  return {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    FAKE_DOCKER_LOG: dockerLog,
    FAKE_NPM_LOG: npmLog,
  };
}

function execute(path: string, environment: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolveExecution, rejectExecution) => {
    execFile(path, { env: environment }, (error) => error === null ? resolveExecution() : rejectExecution(error));
  });
}
