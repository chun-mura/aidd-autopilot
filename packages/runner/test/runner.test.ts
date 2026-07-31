import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  InvalidRunRequestError,
  Runner,
  type Workflow,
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
  it("returns blocked when the workflow emits an invalid result", async () => {
    const { requestPath } = await writeRequest();
    const workflow: Workflow = { run: async () => ({ status: "finished" }) };

    const result = await new Runner(workflow).execute(requestPath);

    expect(result.status).toBe("blocked");
    expect(result.failure?.code).toBe("invalid_workflow_result");
  });

  it("writes events before the immutable result", async () => {
    const { artifactDirectory, request, requestPath } = await writeRequest();
    const result: RunResult = {
      schema_version: 1,
      run_id: request.run_id,
      status: "succeeded",
      finished_at: "2026-08-01T00:00:02.000Z",
      artifacts: {},
    };
    const workflow: Workflow = {
      run: async ({ artifactStore }) => {
        expect(await fileExists(join(artifactDirectory, "result.json"))).toBe(false);
        await artifactStore.appendEvent(event(request.run_id, "phase_started", "2026-08-01T00:00:00.000Z"));
        await artifactStore.appendEvent(event(request.run_id, "phase_completed", "2026-08-01T00:00:01.000Z"));
        return result;
      },
    };

    await new Runner(workflow).execute(requestPath);

    const events = (await readFile(join(artifactDirectory, "events.ndjson"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(events).toHaveLength(2);
    expect(JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8"))).toMatchObject({
      status: "succeeded",
    });
  });

  it("rejects an invalid request before invoking the workflow", async () => {
    const artifactDirectory = await makeTemporaryDirectory();
    const requestPath = join(artifactDirectory, "request.json");
    await writeFile(requestPath, JSON.stringify({ schema_version: 1, run_id: "run-1" }));
    let invoked = false;
    const workflow: Workflow = {
      run: async () => {
        invoked = true;
        return {};
      },
    };

    await expect(new Runner(workflow).execute(requestPath)).rejects.toBeInstanceOf(InvalidRunRequestError);
    expect(invoked).toBe(false);
    expect(await fileExists(join(artifactDirectory, "result.json"))).toBe(false);
  });

  it("rejects a request that redirects artifacts outside its directory", async () => {
    const { request, requestPath } = await writeRequest();
    const redirectedDirectory = await makeTemporaryDirectory();
    await writeFile(requestPath, `${JSON.stringify({
      ...request,
      workspace: { ...request.workspace, artifact_dir: redirectedDirectory },
    })}\n`);
    let invoked = false;
    const workflow: Workflow = {
      run: async () => {
        invoked = true;
        return {};
      },
    };

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("artifact_dir");
    expect(invoked).toBe(false);
    expect(await fileExists(join(redirectedDirectory, "result.json"))).toBe(false);
  });

  it("fails before invoking the workflow when a result already exists", async () => {
    const { artifactDirectory, requestPath } = await writeRequest();
    const originalResult = "existing immutable result\n";
    const originalManifest = "existing manifest\n";
    await writeFile(join(artifactDirectory, "result.json"), originalResult);
    await writeFile(join(artifactDirectory, "manifest.json"), originalManifest);
    let invoked = false;
    const workflow: Workflow = {
      run: async () => {
        invoked = true;
        return {};
      },
    };

    await expect(new Runner(workflow).execute(requestPath)).rejects.toThrow("already finalized");
    expect(invoked).toBe(false);
    expect(await readFile(join(artifactDirectory, "result.json"), "utf8")).toBe(originalResult);
    expect(await readFile(join(artifactDirectory, "manifest.json"), "utf8")).toBe(originalManifest);
  });
});

describe("runner CLI", () => {
  it("exits 0 for a valid finalized result", async () => {
    const { requestPath } = await writeRequest();
    const workflowModule = await writeWorkflowModule(`
      export const workflow = {
        async run({ request }) {
          return {
            schema_version: 1,
            run_id: request.run_id,
            status: "succeeded",
            finished_at: "2026-08-01T00:00:00.000Z",
            artifacts: {}
          };
        }
      };
    `);

    expect(await runCli(requestPath, workflowModule)).toBe(0);
  });

  it("exits 2 for invalid request input", async () => {
    const directory = await makeTemporaryDirectory();
    const requestPath = join(directory, "request.json");
    await writeFile(requestPath, "{}\n");
    const workflowModule = await writeWorkflowModule("export const workflow = { async run() { return {}; } };\n");

    expect(await runCli(requestPath, workflowModule)).toBe(2);
  });

  it("exits 3 for an invalid workflow result", async () => {
    const { requestPath } = await writeRequest();
    const workflowModule = await writeWorkflowModule("export const workflow = { async run() { return { status: 'done' }; } };\n");

    expect(await runCli(requestPath, workflowModule)).toBe(3);
  });
});

function event(runId: string, type: "phase_started" | "phase_completed", occurredAt: string) {
  return { schema_version: 1 as const, run_id: runId, type, occurred_at: occurredAt, phase: "workflow" };
}

async function writeRequest(): Promise<{
  artifactDirectory: string;
  request: RunRequest;
  requestPath: string;
}> {
  const artifactDirectory = await makeTemporaryDirectory();
  const request: RunRequest = {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "fixture", repository: "owner/repo", issue_number: 7 },
    issue_context: { title: "Implement it", body: "", comments: [] },
    workflow: { id: "fixture", version: "1" },
    limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", artifact_dir: artifactDirectory },
  };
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

async function writeWorkflowModule(source: string): Promise<string> {
  const directory = await makeTemporaryDirectory();
  const path = join(directory, "workflow.mjs");
  await writeFile(path, source);
  return pathToFileURL(path).href;
}

async function runCli(requestPath: string, workflowModule: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repositoryRoot, "packages/runner/dist/cli.js"), "--request", requestPath], {
      env: { ...process.env, AIDD_RUNNER_WORKFLOW_MODULE: workflowModule },
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? -1));
  });
}
