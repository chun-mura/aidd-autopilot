import { execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { Runner, seedClaudeConfig, type WorkflowProcess } from "../src/index.js";
import { commitFile, git, makeRepository, removeDirectories, temporaryDirectory } from "./support/git-fixture.js";

// Agent-stage behavior: the branch bundle the runner writes after the workflow, and the CLI's
// stdin contract for the model credential. Real git is used for the bundle cases.

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
const roots: string[] = [];
const BRANCH = "aidd/issue-7";
const MODEL_SECRET = "AIDD_FAKE_SECRET_agent_stage";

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
  await removeDirectories(roots);
});

describe("agent-stage branch bundle", () => {
  it("turns a succeeded result with no workflow commit into blocked and writes no bundle", async () => {
    const { artifactDirectory, requestPath, base } = await fixture();
    const workflow = await workflowProgram(`send("result", succeededResult(request.run_id));`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result.status).toBe("blocked");
    expect(result.artifacts.failure_code).toBe("no_branch_commits");
    await expect(access(join(artifactDirectory, "branch.bundle"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8"))).toMatchObject({ status: "blocked" });
  });

  it("turns a split_proposed result with no workflow commit into blocked", async () => {
    const { requestPath, base } = await fixture();
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), status: "split_proposed" });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result.status).toBe("blocked");
    expect(result.artifacts.failure_code).toBe("no_branch_commits");
  });

  it("bundles the workflow's commits after base, records them in the manifest, and keeps succeeded", async () => {
    const { artifactDirectory, requestPath, base, repository } = await fixture();
    const workflow = await workflowProgram(`
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-q", "-m", "work"], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.invalid",
          GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      send("result", succeededResult(request.run_id));
    `);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result.status).toBe("succeeded");
    expect(result.artifacts.failure_code).toBeUndefined();
    const tip = git(repository, ["rev-parse", "HEAD"]);
    const verify = git(repository, ["rev-list", "--count", `${base}..${tip}`]);
    expect(verify).toBe("1");
    const persisted = JSON.parse(await readFile(join(artifactDirectory, "result.json"), "utf8")) as RunResult;
    const manifest = JSON.parse(await readFile(join(artifactDirectory, persisted.manifest!.file), "utf8")) as { artifacts: Record<string, string> };
    expect(Object.keys(manifest.artifacts)).toContain("branch.bundle");
    await expect(access(join(artifactDirectory, "branch.bundle"))).resolves.toBeUndefined();
  });

  it("keeps a blocked result as blocked while still writing its work-in-progress bundle", async () => {
    const { artifactDirectory, requestPath, base, repository } = await fixture();
    await commitFile(repository, "work.txt", "wip\n", "wip");
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), status: "blocked", artifacts: { failure_code: "verification_failed" } });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "verification_failed" } });
    await expect(access(join(artifactDirectory, "branch.bundle"))).resolves.toBeUndefined();
  });

  it("keeps a no_changes result without a commit and writes no bundle", async () => {
    const { artifactDirectory, requestPath, base } = await fixture();
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), status: "no_changes", artifacts: {} });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result.status).toBe("no_changes");
    await expect(access(join(artifactDirectory, "branch.bundle"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks a no_changes result that has commits", async () => {
    const { requestPath, base, repository } = await fixture();
    await commitFile(repository, "work.txt", "change\n", "change");
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), status: "no_changes", artifacts: {} });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result).toMatchObject({ status: "blocked", artifacts: { failure_code: "no_changes_with_commits" } });
  });
});

describe("agent-stage knowledge bundle", () => {
  const knowledge = { enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5 };

  it("writes knowledge.bundle for the knowledge branch the result names, and lists it in the manifest", async () => {
    const { artifactDirectory, requestPath, base, repository } = await fixture({ knowledge });
    await commitFile(repository, "work.txt", "work\n", "work");
    git(repository, ["branch", `${BRANCH}-knowledge`, base]);
    git(repository, ["checkout", "-q", `${BRANCH}-knowledge`]);
    await commitFile(repository, "CLAUDE.md", "## a\n- b\n", "knowledge");
    git(repository, ["checkout", "-q", BRANCH]);
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), artifacts: { branch: "${BRANCH}", knowledge_branch: "${BRANCH}-knowledge" } });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result).toMatchObject({ status: "succeeded", artifacts: { knowledge_branch: `${BRANCH}-knowledge` } });
    const manifest = JSON.parse(await readFile(join(artifactDirectory, result.manifest!.file), "utf8")) as { artifacts: Record<string, string> };
    expect(Object.keys(manifest.artifacts)).toContain("knowledge.bundle");
  });

  it.each([
    ["names another branch", { knowledge }, "aidd/other"],
    ["has knowledge disabled", { knowledge: { ...knowledge, enabled: false } }, `${BRANCH}-knowledge`],
  ])("drops the knowledge branch when the request %s", async (_name, requestOverrides, named) => {
    const { artifactDirectory, requestPath, base, repository } = await fixture(requestOverrides);
    await commitFile(repository, "work.txt", "work\n", "work");
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), artifacts: { branch: "${BRANCH}", knowledge_branch: "${named}" } });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result.status).toBe("succeeded");
    expect(result.artifacts).not.toHaveProperty("knowledge_branch");
    expect(result.artifacts.knowledge_rejected).toBe("unexpected-branch");
    await expect(access(join(artifactDirectory, "knowledge.bundle"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the run succeeded and records bundle-failed when the knowledge branch does not exist", async () => {
    const { requestPath, base, repository } = await fixture({ knowledge });
    await commitFile(repository, "work.txt", "work\n", "work");
    const workflow = await workflowProgram(`send("result", { ...succeededResult(request.run_id), artifacts: { branch: "${BRANCH}", knowledge_branch: "${BRANCH}-knowledge" } });`);

    const result = await new Runner(workflow, { baseSha: base }).execute(requestPath);

    expect(result).toMatchObject({ status: "succeeded", artifacts: { knowledge_rejected: "bundle-failed" } });
  });
});

describe("agent-stage Claude configuration seed", () => {
  it("copies the image's plugin configuration into the writable config directory", async () => {
    const directory = await temporaryDirectory(roots);
    const seed = join(directory, "seed");
    const target = join(directory, "config");
    await mkdir(join(seed, "plugins"), { recursive: true });
    await writeFile(join(seed, "plugins", "installed.json"), "{}\n");
    await mkdir(target);

    await seedClaudeConfig(seed, target);

    expect(await readFile(join(target, "plugins", "installed.json"), "utf8")).toBe("{}\n");
    await expect(access(join(seed, "plugins", "installed.json"))).resolves.toBeUndefined();
  });
});

describe("agent-stage CLI credential envelope", () => {
  it("exits 2 without writing a result when no model credential envelope arrives on stdin", async () => {
    const { requestPath, artifactDirectory } = await fixture();
    const workflow = await workflowProgram(`send("result", succeededResult(request.run_id));`);

    const code = await spawnCli(requestPath, workflow, { stdin: "" });

    expect(code).toBe(2);
    await expect(access(join(artifactDirectory, "result.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exits 2 for an envelope with an unknown field, and never echoes the value", async () => {
    const { requestPath } = await fixture();
    const workflow = await workflowProgram(`send("result", succeededResult(request.run_id));`);

    const stderr: string[] = [];
    const code = await spawnCli(requestPath, workflow, {
      stdin: `${JSON.stringify({ schema: "aidd-runner-secrets/v1", model_token: MODEL_SECRET, extra: MODEL_SECRET })}\n`,
      onStderr: (text) => stderr.push(text),
    });

    expect(code).toBe(2);
    expect(stderr.join("")).toContain("unknown field");
    expect(stderr.join("")).not.toContain(MODEL_SECRET);
  });
});

async function fixture(requestOverrides: Partial<RunRequest> = {}): Promise<{
  artifactDirectory: string;
  requestPath: string;
  base: string;
  repository: string;
}> {
  const directory = await temporaryDirectory(roots);
  const repository = join(directory, "workspace");
  const { base } = await makeRepository(repository);
  git(repository, ["checkout", "-q", "-b", BRANCH]);
  const artifactDirectory = join(directory, "artifacts");
  await mkdir(artifactDirectory);
  const request: RunRequest = {
    schema_version: 1,
    run_id: "run-agent-1",
    task: { provider: "fixture", repository: "owner/repo", issue_number: 7 },
    issue_context: { title: "Implement it", body: "", comments: [] },
    workflow: { id: "fixture", version: "1" },
    limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 },
    workspace: { branch: BRANCH, artifact_dir: artifactDirectory, working_dir: repository },
    ...requestOverrides,
  };
  const requestPath = join(artifactDirectory, "request.json");
  await writeFile(requestPath, `${JSON.stringify(request)}\n`);
  return { artifactDirectory, requestPath, base, repository };
}

async function workflowProgram(program: string): Promise<WorkflowProcess> {
  const directory = await temporaryDirectory(roots);
  const path = join(directory, "workflow.mjs");
  await writeFile(path, `
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const request = JSON.parse(input);
    const send = (kind, payload) => process.stdout.write(JSON.stringify({ protocol_version: 1, kind, payload }) + "\\n");
    const succeededResult = (runId) => ({
      schema_version: 1, run_id: runId, status: "succeeded",
      finished_at: "2026-08-01T00:00:00.000Z", artifacts: { branch: "${BRANCH}" },
    });
    ${program}
  `);
  return { command: process.execPath, arguments: [path] };
}

function spawnCli(
  requestPath: string,
  workflow: WorkflowProcess,
  options: { stdin: string; onStderr?: (text: string) => void },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repositoryRoot, "packages/runner/dist/cli.js"), "--request", requestPath], {
      env: {
        PATH: process.env.PATH ?? "",
        AIDD_RUNNER_WORKFLOW_COMMAND: workflow.command,
        AIDD_RUNNER_WORKFLOW_ARGUMENTS: JSON.stringify(workflow.arguments ?? []),
        AIDD_RUNNER_BASE_SHA: "a".repeat(40),
      },
      stdio: ["pipe", "ignore", "pipe"],
    });
    child.stderr.on("data", (chunk: Buffer) => options.onStderr?.(chunk.toString("utf8")));
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? -1));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin);
  });
}
