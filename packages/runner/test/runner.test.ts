import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  InvalidRunRequestError,
  Runner,
  type WorkflowProcess,
} from "../src/index.js";

const temporaryDirectories: string[] = [];
const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    execFile(
      join(repositoryRoot, "node_modules/esbuild/bin/esbuild"),
      [
        join(repositoryRoot, "packages/runner/src/cli.ts"),
        "--bundle",
        "--platform=node",
        "--format=esm",
        `--outfile=${join(repositoryRoot, "packages/runner/dist/cli.js")}`,
      ],
      (error) => error === null ? resolve() : reject(error),
    );
  });
});

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("Runner", () => {
  it("rejects a workflow identity equal to the artifact-finalizing runner identity", async () => {
    const { requestPath } = await writeRequest();
    const uid = typeof process.geteuid === "function" ? process.geteuid() : 0;
    const workflow = await writeWorkflowProgram(`send("result", validResult(request.run_id));`);

    await expect(new Runner(workflow, { workflowIdentity: { uid, gid: uid } }).execute(requestPath))
      .rejects.toThrow("distinct OS user");
  });
  it("returns blocked when the workflow emits an invalid result", async () => {
    const { requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`send("result", { status: "finished" });`);

    const result = await new Runner(workflow).execute(requestPath);

    expect(result.status).toBe("blocked");
    expect(result.failure?.code).toBe("invalid_workflow_result");
  });

  it("does not disclose the artifact directory or finalization capability to the workflow", async () => {
    const { artifactDirectory, request, requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`
      const serialized = JSON.stringify(request);
      send("result", {
        schema_version: 1,
        run_id: request.run_id,
        status: serialized.includes("artifact_dir")
          || serialized.includes(${JSON.stringify(artifactDirectory)})
          || process.argv.some((value) => value.includes(${JSON.stringify(artifactDirectory)}))
          ? "blocked"
          : "succeeded",
        finished_at: "2026-08-01T00:00:00.000Z",
        artifacts: {}
      });
    `);
    workflow.arguments = [...(workflow.arguments ?? []), artifactDirectory];

    const execution = await new Runner(workflow).execute(requestPath);

    expect(execution.status).toBe("succeeded");
    expect(execution.run_id).toBe(request.run_id);
  });

  it("rejects a request whose working directory is inside the artifact root", async () => {
    const { artifactDirectory, request, requestPath } = await writeRequest();
    const markerPath = join(artifactDirectory, "invoked");
    await writeFile(requestPath, `${JSON.stringify({
      ...request,
      workspace: { ...request.workspace, working_dir: artifactDirectory },
    })}\n`);
    const workflow = await writeWorkflowProgram(`
      await import("node:fs/promises").then(({ writeFile }) => writeFile(${JSON.stringify(markerPath)}, "yes"));
      send("result", validResult(request.run_id));
    `);

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("working_dir");
    expect(await fileExists(markerPath)).toBe(false);
  });

  it("rejects a request string containing the canonical artifact root", async () => {
    const realParent = await makeTemporaryDirectory();
    const linkContainer = await makeTemporaryDirectory();
    const realArtifactDirectory = join(realParent, "artifacts");
    await mkdir(realArtifactDirectory);
    const linkedParent = join(linkContainer, "current");
    await symlink(realParent, linkedParent);
    const declaredArtifactDirectory = join(linkedParent, "artifacts");
    const requestPath = join(declaredArtifactDirectory, "request.json");
    const request = runRequest(declaredArtifactDirectory);
    const canonicalArtifactDirectory = await realpath(declaredArtifactDirectory);
    request.issue_context.body = `read ${canonicalArtifactDirectory}/secret`;
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const markerPath = join(realArtifactDirectory, "invoked");
    const workflow = await writeWorkflowProgram(`
      await import("node:fs/promises").then(({ writeFile }) => writeFile(${JSON.stringify(markerPath)}, "yes"));
      send("result", validResult(request.run_id));
    `);

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("artifact root");
    expect(await fileExists(markerPath)).toBe(false);
  });

  it.each(["key", "value"] as const)("rejects an environment %s containing the artifact root", async (position) => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const markerPath = join(artifactDirectory, "invoked");
    const workflow = await writeWorkflowProgram(`
      await import("node:fs/promises").then(({ writeFile }) => writeFile(${JSON.stringify(markerPath)}, "yes"));
      send("result", validResult(request.run_id));
    `);
    workflow.environment = position === "key"
      ? { [`LEAK_${artifactDirectory}`]: "safe" }
      : { SAFE_NAME: `leak:${artifactDirectory}` };

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("environment");
    expect(await fileExists(markerPath)).toBe(false);
  });

  it("rejects a workflow command whose canonical path is inside the artifact root", async () => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const executablePath = join(artifactDirectory, "workflow");
    const markerPath = join(artifactDirectory, "invoked");
    await writeFile(executablePath, `#!${process.execPath}\nawait import("node:fs/promises").then(({ writeFile }) => writeFile(${JSON.stringify(markerPath)}, "yes"));\n`);
    await chmod(executablePath, 0o700);
    const aliasDirectory = await makeTemporaryDirectory();
    const commandAlias = join(aliasDirectory, "workflow");
    await symlink(executablePath, commandAlias);

    await expect(new Runner({ command: commandAlias }).execute(requestPath)).rejects.toThrow("command");
    expect(await fileExists(markerPath)).toBe(false);
  });

  it("uses an artifact-independent argv0 for the workflow", async () => {
    const { requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`
      send("result", {
        ...validResult(request.run_id),
        artifacts: { argv0: process.argv0 }
      });
    `);

    const execution = await new Runner(workflow).execute(requestPath);

    expect(execution.artifacts.argv0).toBe("aidd-autopilot-workflow");
  });

  it("does not inherit an artifact-root working directory into the workflow", async () => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`
      send("result", {
        ...validResult(request.run_id),
        artifacts: { child_cwd: process.cwd() }
      });
    `);
    const originalWorkingDirectory = process.cwd();

    try {
      process.chdir(artifactDirectory);
      const execution = await new Runner(workflow).execute(requestPath);

      expect(execution.status).toBe("succeeded");
      expect(execution.artifacts.child_cwd).not.toBe(await realpath(artifactDirectory));
    } finally {
      process.chdir(originalWorkingDirectory);
    }
  });

  it("writes schema-validated child events before the immutable result", async () => {
    const { artifactDirectory, request, requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`
      send("event", ${JSON.stringify(event(request.run_id, "phase_started", "2026-08-01T00:00:00.000Z"))});
      send("event", ${JSON.stringify(event(request.run_id, "phase_completed", "2026-08-01T00:00:01.000Z"))});
      send("result", {
        schema_version: 1,
        run_id: request.run_id,
        status: "succeeded",
        finished_at: "2026-08-01T00:00:02.000Z",
        artifacts: {}
      });
    `);

    const execution = await new Runner(workflow).execute(requestPath);

    const events = (await readFile(join(artifactDirectory, "events.ndjson"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(events).toHaveLength(2);
    const eventContents = await readFile(join(artifactDirectory, "events.ndjson"), "utf8");
    const persistedResult = JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8")) as RunResult;
    expect(persistedResult.manifest).toEqual(execution.manifest);
    const manifestReference = persistedResult.manifest;
    if (manifestReference === undefined) throw new Error("Finalized result must reference its manifest");
    expect(manifestReference.file).toBe(`manifest.${manifestReference.sha256}.json`);
    const manifestContents = await readFile(join(artifactDirectory, manifestReference.file), "utf8");
    expect(createHash("sha256").update(manifestContents).digest("hex")).toBe(manifestReference.sha256);
    const manifest = JSON.parse(manifestContents) as {
      artifacts: Record<string, string>;
    };
    expect(manifest.artifacts["events.ndjson"]).toBe(createHash("sha256").update(eventContents).digest("hex"));
    expect(persistedResult).toMatchObject({
      status: "succeeded",
    });
    expect(await fileExists(join(artifactDirectory, "manifest.json"))).toBe(false);
  });

  it.each([
    ["non-JSON output", `process.stdout.write("not-json\\n");`],
    ["an event without a result", `send("event", ${JSON.stringify(event("run-1", "phase_started", "2026-08-01T00:00:00.000Z"))});`],
    ["multiple results", `
      send("result", validResult(request.run_id));
      send("result", validResult(request.run_id));
    `],
    ["an event after the result", `
      send("result", validResult(request.run_id));
      send("event", ${JSON.stringify(event("run-1", "phase_completed", "2026-08-01T00:00:01.000Z"))});
    `],
    ["an unsupported protocol version", `
      process.stdout.write(JSON.stringify({ protocol_version: 2, kind: "result", payload: validResult(request.run_id) }) + "\\n");
    `],
  ])("finalizes blocked for %s", async (_description, program) => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(program);

    const result = await new Runner(workflow).execute(requestPath);

    expect(result).toMatchObject({ status: "blocked", failure: { code: "workflow_protocol_error" } });
    expect(JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8"))).toMatchObject({
      status: "blocked",
      artifacts: { failure_code: "workflow_protocol_error" },
    });
  });

  it("finalizes blocked when the workflow exits non-zero after a valid result", async () => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`
      send("result", validResult(request.run_id));
      process.exitCode = 9;
    `);

    const result = await new Runner(workflow).execute(requestPath);

    expect(result).toMatchObject({ status: "blocked", failure: { code: "workflow_process_failed" } });
    expect(JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8"))).toMatchObject({
      status: "blocked",
      artifacts: { failure_code: "workflow_process_failed" },
    });
  });

  it("finalizes blocked when the workflow exceeds the wall-clock limit", async () => {
    const { artifactDirectory, requestPath } = await writeRequest({ maxWallClockSeconds: 1 });
    const workflow = await writeWorkflowProgram(`
      setInterval(() => undefined, 10_000);
    `);

    const result = await new Runner(workflow).execute(requestPath);

    expect(result).toMatchObject({
      status: "blocked",
      failure: {
        code: "workflow_process_failed",
        errors: ["Workflow exceeded max_wall_clock_seconds (1)"],
      },
    });
    expect(JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8"))).toMatchObject({
      status: "blocked",
      artifacts: { failure_code: "workflow_process_failed" },
    });
  });

  it("rejects an invalid child event without appending it and finalizes blocked", async () => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`
      send("event", { schema_version: 1, run_id: request.run_id, type: "made_up", occurred_at: "2026-08-01T00:00:00.000Z" });
      send("result", validResult(request.run_id));
    `);

    const result = await new Runner(workflow).execute(requestPath);

    expect(result).toMatchObject({ status: "blocked", failure: { code: "workflow_protocol_error" } });
    // The finalized run still carries its events file, and the rejected event was never appended.
    expect(await readFile(join(artifactDirectory, "events.ndjson"), "utf8")).toBe("");
  });

  it("rejects an invalid request before spawning the workflow", async () => {
    const artifactDirectory = await makeTemporaryDirectory();
    const requestPath = join(artifactDirectory, "request.json");
    const markerPath = join(artifactDirectory, "invoked");
    await writeFile(requestPath, JSON.stringify({ schema_version: 1, run_id: "run-1" }));
    const workflow = await writeWorkflowProgram(`
      await import("node:fs/promises").then(({ writeFile }) => writeFile(${JSON.stringify(markerPath)}, "yes"));
    `);

    await expect(new Runner(workflow).execute(requestPath)).rejects.toBeInstanceOf(InvalidRunRequestError);
    expect(await fileExists(markerPath)).toBe(false);
    expect(await fileExists(join(artifactDirectory, "result.json"))).toBe(false);
  });

  it("rejects a request that redirects artifacts outside its directory", async () => {
    const { request, requestPath } = await writeRequest();
    const redirectedDirectory = await makeTemporaryDirectory();
    await writeFile(requestPath, `${JSON.stringify({
      ...request,
      workspace: { ...request.workspace, artifact_dir: redirectedDirectory },
    })}\n`);
    const workflow = await writeWorkflowProgram(`send("result", validResult(request.run_id));`);

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("artifact_dir");
    expect(await fileExists(join(redirectedDirectory, "result.json"))).toBe(false);
  });

  it("fails before spawning the workflow when a result already exists", async () => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const markerPath = join(artifactDirectory, "invoked");
    const originalResult = "existing immutable result\n";
    const originalManifest = "existing manifest\n";
    await writeFile(join(artifactDirectory, "result.json"), originalResult);
    await writeFile(join(artifactDirectory, "manifest.json"), originalManifest);
    const workflow = await writeWorkflowProgram(`
      await import("node:fs/promises").then(({ writeFile }) => writeFile(${JSON.stringify(markerPath)}, "yes"));
    `);

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("already finalized");
    expect(await fileExists(markerPath)).toBe(false);
    expect(await readFile(join(artifactDirectory, "result.json"), "utf8")).toBe(originalResult);
    expect(await readFile(join(artifactDirectory, "manifest.json"), "utf8")).toBe(originalManifest);
  });

  it("rejects a symlink artifact root before spawning the workflow", async () => {
    const realArtifactDirectory = await makeTemporaryDirectory();
    const linkParent = await makeTemporaryDirectory();
    const artifactDirectory = join(linkParent, "artifacts");
    await symlink(realArtifactDirectory, artifactDirectory);
    const requestPath = join(artifactDirectory, "request.json");
    const request = runRequest(artifactDirectory);
    await writeFile(requestPath, `${JSON.stringify(request)}\n`);
    const workflow = await writeWorkflowProgram(`send("result", validResult(request.run_id));`);

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("symbolic link");
    expect(await fileExists(join(realArtifactDirectory, "result.json"))).toBe(false);
  });
});

describe("runner CLI", () => {
  it("exits 0 for a valid finalized result", async () => {
    const { requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`send("result", validResult(request.run_id));`);

    expect(await runCli(requestPath, workflow)).toBe(0);
  });

  it("does not inherit runner control variables into the workflow", async () => {
    const { requestPath } = await writeRequest();
    const outputDirectory = await makeTemporaryDirectory();
    const workflow = await writeWorkflowProgram(`
      const leaked = ["AIDD_RUNNER_ARTIFACT_DIR", "AIDD_RUNNER_WORKFLOW_UID", "AIDD_RUNNER_WORKFLOW_GID",
        "AIDD_RUNNER_WORKFLOW_COMMAND", "AIDD_RUNNER_WORKFLOW_ARGUMENTS"].some((name) => process.env[name] !== undefined);
      send("result", { ...validResult(request.run_id), status: leaked ? "blocked" : "succeeded" });
    `);

    expect(await runCli(requestPath, workflow, { AIDD_RUNNER_ARTIFACT_DIR: outputDirectory })).toBe(0);
    expect(JSON.parse(await readFile(join(outputDirectory, "result.json"), "utf8"))).toMatchObject({ status: "succeeded" });
  });

  it("passes the pinned base commit to the workflow", async () => {
    const { requestPath } = await writeRequest();
    const outputDirectory = await makeTemporaryDirectory();
    const workflow = await writeWorkflowProgram(`
      const passed = process.env.AIDD_RUNNER_BASE_SHA === "a".repeat(40);
      send("result", { ...validResult(request.run_id), status: passed ? "succeeded" : "blocked" });
    `);

    expect(await runCli(requestPath, workflow, { AIDD_RUNNER_ARTIFACT_DIR: outputDirectory })).toBe(0);
    expect(JSON.parse(await readFile(join(outputDirectory, "result.json"), "utf8"))).toMatchObject({ status: "succeeded" });
  });

  it("exits 2 for invalid request input", async () => {
    const directory = await makeTemporaryDirectory();
    const requestPath = join(directory, "request.json");
    await writeFile(requestPath, "{}\n");
    const workflow = await writeWorkflowProgram(`send("result", validResult(request.run_id));`);

    expect(await runCli(requestPath, workflow)).toBe(2);
  });

  it("exits 3 for invalid workflow protocol output", async () => {
    const { requestPath } = await writeRequest();
    const workflow = await writeWorkflowProgram(`process.stdout.write("invalid\\n");`);

    expect(await runCli(requestPath, workflow)).toBe(3);
  });
});

function event(runId: string, type: "phase_started" | "phase_completed", occurredAt: string) {
  return { schema_version: 1 as const, run_id: runId, type, occurred_at: occurredAt, phase: "workflow" };
}

function runRequest(artifactDirectory: string, maxWallClockSeconds = 60): RunRequest {
  return {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "fixture", repository: "owner/repo", issue_number: 7 },
    issue_context: { title: "Implement it", body: "", comments: [] },
    workflow: { id: "fixture", version: "1" },
    limits: { max_usd: 1, max_wall_clock_seconds: maxWallClockSeconds, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", artifact_dir: artifactDirectory },
  };
}

async function writeRequest(options: { maxWallClockSeconds?: number } = {}): Promise<{
  artifactDirectory: string;
  request: RunRequest;
  requestPath: string;
}> {
  const artifactDirectory = await makeTemporaryDirectory();
  const request = runRequest(artifactDirectory, options.maxWallClockSeconds);
  const requestPath = join(artifactDirectory, "request.json");
  await writeFile(requestPath, `${JSON.stringify(request)}\n`);
  return { artifactDirectory, request, requestPath };
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-runner-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function writeWorkflowProgram(program: string): Promise<WorkflowProcess> {
  const directory = await makeTemporaryDirectory();
  const path = join(directory, "workflow.mjs");
  await writeFile(path, `
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const request = JSON.parse(input);
    const send = (kind, payload) => process.stdout.write(JSON.stringify({ protocol_version: 1, kind, payload }) + "\\n");
    const validResult = (runId) => ({
      schema_version: 1,
      run_id: runId,
      status: "succeeded",
      finished_at: "2026-08-01T00:00:00.000Z",
      artifacts: {}
    });
    ${program}
  `);
  return { command: process.execPath, arguments: [path] };
}

async function runCli(requestPath: string, workflow: WorkflowProcess, extraEnvironment: NodeJS.ProcessEnv = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repositoryRoot, "packages/runner/dist/cli.js"), "--request", requestPath], {
      env: {
        PATH: process.env.PATH ?? "",
        AIDD_RUNNER_WORKFLOW_COMMAND: workflow.command,
        AIDD_RUNNER_WORKFLOW_ARGUMENTS: JSON.stringify(workflow.arguments ?? []),
        AIDD_RUNNER_BASE_SHA: "a".repeat(40),
        AIDD_RUNNER_MODEL_ENV: "CLAUDE_CODE_OAUTH_TOKEN",
        ...extraEnvironment,
      },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? -1));
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${JSON.stringify({ schema: "aidd-runner-secrets/v1", model_token: "AIDD_FAKE_SECRET_test" })}\n`);
  });
}
