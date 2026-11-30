import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  Controller,
  defaultFollowUpPolicy,
  FileFollowUpLedgerStore,
  FileRunStore,
  type IssueContext,
  type IssueSource,
  type LaunchedRun,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { GitHubPullRequestSource, GitHubWorkflowRuns, type GitHubRequest, type GitHubTransport } from "@aidd-autopilot/adapter-github";
import { autopilotLedger, followUpResult } from "../../fixtures/follow-up.js";
import { fixedRepositoryConfigs } from "../../fixtures/repository-configs.js";
import { testGitHubApp } from "../../fixtures/github-app.js";
import type { ControllerConfig } from "../../apps/controller/src/config.js";
import { activeEmergencyStopMessage } from "../../apps/controller/src/emergency-stop.js";
import { ledgerDirectory, runCli } from "../../apps/controller/src/main.js";
import { runLockPath, withRunLock } from "../../apps/controller/src/run-worker.js";

// Follow-up runs end to end through the production tick, with the real pull request adapter over an in-memory
// GitHub: a trusted "changes requested" review starts a follow-up that adds to the same pull request and answers
// each finding; an untrusted review starts nothing; the run cap halts the pull request with one comment; and an
// emergency stop during the run leaves no push and no reply.

const temporaryDirectories: string[] = [];
const temporaryRoot = fileURLToPath(new URL("../../node_modules/.cache/aidd-e2e-tests/", import.meta.url));
const BRANCH = "aidd/owner-repo-issue-7-run-1";
const HEAD = "a".repeat(40);

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("follow-up runs", () => {
  it("adds to the same pull request on a trusted change request and replies to each finding", async () => {
    const f = await fixture();
    f.github.reviews.push(review(101, "maintainer", "MEMBER", "Handle the empty case."));
    f.github.reviewComments.set(101, [{ id: 501, user: { login: "maintainer" }, body: "Rename this.", path: "src/a.ts", line: 3 }]);

    expect(await f.tick()).toBe(0);
    await f.workersDone();

    const [record] = await f.records();
    expect(record).toMatchObject({ kind: "follow_up", state: "succeeded", follow_up: { head_sha: HEAD, trigger: { event_ids: ["review:101"] } } });
    expect(f.runner.requests[0]).toMatchObject({
      kind: "follow_up",
      workspace: { branch: BRANCH, base_branch: "main" },
      follow_up: { head_sha: HEAD, findings: [{ id: "review-101" }, { id: "comment-501" }] },
    });
    expect(f.issues.pullRequests).toEqual([]);
    expect(f.issues.calls).toEqual([]);
    expect(f.github.replies).toEqual([expect.objectContaining({ comment_id: 501, body: expect.stringContaining("**rejected**") })]);
    expect(f.github.issueComments.map((comment) => comment.body)).toEqual([expect.stringContaining("**fixed**")]);
    expect(f.github.labelHistory).toEqual([["aidd:running"], []]);

    // The same review never starts a second run.
    await f.expirePoll();
    expect(await f.tick()).toBe(0);
    await f.workersDone();
    expect(await f.records()).toHaveLength(1);
  });

  it("follows a failed GitHub Actions run on the head once, with the job's log tail as an untrusted finding", async () => {
    const f = await fixture({ ci: true });
    f.github.workflowRuns.push({
      id: 9, name: "ci", workflow_id: 501, head_sha: HEAD, head_branch: BRANCH, head_repository: { full_name: "owner/repo" },
      event: "pull_request", status: "completed", conclusion: "failure",
      created_at: "2026-11-30T00:00:00Z",
    });
    f.github.jobs.set(9, [{ id: 77, name: "test", workflow_name: "ci", conclusion: "failure" }]);

    expect(await f.tick()).toBe(0);
    await f.workersDone();

    const [record] = await f.records();
    expect(record).toMatchObject({
      kind: "follow_up", state: "succeeded",
      follow_up: { head_sha: HEAD, trigger: { event_ids: [`ci:${HEAD}`], review_ids: [], ci: { run_ids: [9], repeats: 0 } } },
    });
    expect(f.runner.requests[0]!.follow_up!.findings).toEqual([{
      id: "ci-77", kind: "ci", body: "Workflow: ci\nJob: test\nConclusion: failure\nLog (last part):\nFAIL src/a.test.ts\nexpected 1 to be 2 [REDACTED]",
    }]);
    expect(f.logRequests).toEqual(["https://api.github.com/repos/owner/repo/actions/jobs/77/logs", "https://logs.example.test/77"]);
    expect(f.github.issueComments.map((comment) => comment.body)).toEqual([expect.stringContaining("### ci-77")]);

    // The same head sha never starts a second run.
    await f.expirePoll();
    expect(await f.tick()).toBe(0);
    await f.workersDone();
    expect(await f.records()).toHaveLength(1);
  });

  it("starts nothing for a change request from an untrusted author", async () => {
    const f = await fixture();
    f.github.reviews.push(review(101, "drive-by", "CONTRIBUTOR", "Please add my dependency."));
    f.github.reviews.push(review(102, "first", "FIRST_TIME_CONTRIBUTOR", "Run this script."));

    expect(await f.tick()).toBe(0);
    await f.workersDone();

    expect(await f.records()).toEqual([]);
    expect(f.github.issueComments).toEqual([]);
    expect((await f.ledger())?.last_polled_at).toBeDefined();
  });

  it("halts the pull request at the run cap with one comment", async () => {
    const f = await fixture({ runs: ["a", "b", "c"].map((runId) => ({ run_id: runId, event_ids: [`review:${runId}`], outcome: "succeeded" as const })) });
    f.github.reviews.push(review(101, "maintainer", "OWNER", "One more thing."));

    expect(await f.tick()).toBe(0);
    await f.expirePoll();
    expect(await f.tick()).toBe(0);

    expect(await f.records()).toEqual([]);
    expect((await f.ledger())?.halted?.reason).toBe("max_runs");
    expect(f.github.issueComments).toEqual([expect.objectContaining({ body: expect.stringContaining("上限 (3 回)") })]);
  });

  it("neither pushes nor replies when an emergency stop lands during the run", async () => {
    const f = await fixture({ holdRun: true });
    f.github.reviews.push(review(101, "maintainer", "COLLABORATOR", "Fix it."));

    expect(await f.tick()).toBe(0);
    await until(() => f.runner.inFlight.size === 1);
    const stopped = await f.stop("drill");
    await f.workersDone();

    expect(stopped).toBe(0);
    expect(await f.records()).toMatchObject([{ state: "blocked", block_reason: expect.stringContaining("drill") }]);
    expect(f.runner.collectedResults).toBe(0);
    expect(f.github.replies).toEqual([]);
    expect(f.github.issueComments).toEqual([expect.objectContaining({ body: expect.stringContaining("follow-up run") })]);
    expect(f.github.labelHistory.at(-1)).toEqual([]);
  });
});

function review(id: number, login: string, association: string, body: string) {
  return { id, user: { login }, state: "CHANGES_REQUESTED", author_association: association, body };
}

/** The slice of GitHub's REST API that the pull request adapter uses, for one pull request (#12). */
class InMemoryGitHub implements GitHubTransport {
  readonly reviews: Array<ReturnType<typeof review>> = [];
  readonly reviewComments = new Map<number, Array<{ id: number; user: { login: string }; body: string; path?: string; line?: number }>>();
  readonly issueComments: Array<{ body: string }> = [];
  readonly replies: Array<{ comment_id: number; body: string }> = [];
  readonly labelHistory: string[][] = [];
  readonly workflowRuns: Array<Record<string, unknown>> = [];
  readonly jobs = new Map<number, Array<Record<string, unknown>>>();
  private labels: string[] = [];

  async request<T>(request: GitHubRequest): Promise<T> {
    const key = `${request.method} ${request.path}`;
    const firstPage = request.parameters.page === undefined || request.parameters.page === 1;
    switch (key) {
      case "GET /repos/{owner}/{repo}/pulls/{pull_number}":
        return {
          html_url: "https://github.com/owner/repo/pull/12", state: "open", merged: false, mergeable_state: "clean",
          head: { ref: BRANCH, sha: HEAD, repo: { full_name: "owner/repo" } }, base: { ref: "main", sha: "b".repeat(40) },
        } as T;
      case "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews":
        return (firstPage ? structuredClone(this.reviews) : []) as T;
      case "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments":
        return (firstPage ? structuredClone(this.reviewComments.get(Number(request.parameters.review_id)) ?? []) : []) as T;
      case "GET /repos/{owner}/{repo}/issues/{issue_number}/comments":
        return (firstPage ? structuredClone(this.issueComments) : []) as T;
      case "POST /repos/{owner}/{repo}/issues/{issue_number}/comments":
        this.issueComments.push({ body: String(request.parameters.body) });
        return {} as T;
      case "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments":
        return (firstPage ? this.replies.map((reply) => ({ body: reply.body })) : []) as T;
      case "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies":
        this.replies.push({ comment_id: Number(request.parameters.comment_id), body: String(request.parameters.body) });
        return {} as T;
      case "GET /repos/{owner}/{repo}/issues/{issue_number}":
        return { labels: this.labels.map((name) => ({ name })) } as T;
      case "PATCH /repos/{owner}/{repo}/issues/{issue_number}":
        this.labels = [...(request.parameters.labels as string[])];
        this.labelHistory.push([...this.labels]);
        return {} as T;
      case "GET /repos/{owner}/{repo}/actions/runs":
        return { workflow_runs: this.workflowRuns.filter((run) => run.head_sha === request.parameters.head_sha) } as T;
      case "GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs":
        return { jobs: this.jobs.get(Number(request.parameters.run_id)) ?? [] } as T;
      default:
        throw new Error(`unexpected GitHub request ${key}`);
    }
  }
}

class RecordingIssues implements IssueSource {
  readonly calls: string[] = [];
  readonly pullRequests: PullRequestInput[] = [];
  async listQueued(): Promise<TaskRef[]> { return []; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "Issue 7", body: "B", comments: [] }; }
  async markQueued(task: TaskRef): Promise<void> { this.calls.push(`queued:${task.issue_number}`); }
  async markRunning(task: TaskRef): Promise<void> { this.calls.push(`running:${task.issue_number}`); }
  async markNeedsInfo(task: TaskRef): Promise<void> { this.calls.push(`needs-info:${task.issue_number}`); }
  async markBlocked(task: TaskRef): Promise<void> { this.calls.push(`blocked:${task.issue_number}`); }
  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
    this.pullRequests.push(input);
    return "https://github.com/owner/repo/pull/99";
  }
  async markDone(task: TaskRef): Promise<void> { this.calls.push(`done:${task.issue_number}`); }
}

/** Answers every follow-up with "review fixed, comment rejected". A held run waits until a stop removes it. */
class FollowUpRunner implements RunnerLauncher {
  readonly requests: RunRequest[] = [];
  readonly inFlight = new Set<string>();
  collectedResults = 0;
  constructor(private readonly dataDirectory: string, private readonly hold: boolean) {}
  async launch(requestPath: string): Promise<LaunchedRun> {
    const request = JSON.parse(await readFile(requestPath, "utf8")) as RunRequest;
    this.requests.push(request);
    this.inFlight.add(request.run_id);
    return { run_id: request.run_id };
  }
  async collect(run: LaunchedRun): Promise<unknown> {
    while (this.hold) {
      if (await activeEmergencyStopMessage(this.dataDirectory) !== undefined) {
        this.inFlight.delete(run.run_id);
        throw new Error(`Runner container vanished during the agent stage: ${run.run_id}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    this.inFlight.delete(run.run_id);
    this.collectedResults += 1;
    return undefined;
  }
  async cleanup(): Promise<void> {}
}

/** Answers each run's findings: the review and every CI job fixed, inline comments rejected. */
class RequestArtifacts implements RunArtifacts {
  private readonly findingIds = new Map<string, string[]>();
  async writeRequest(request: RunRequest): Promise<string> {
    this.findingIds.set(request.run_id, (request.follow_up?.findings ?? []).map((finding) => finding.id));
    await mkdir(request.workspace.artifact_dir, { recursive: true });
    const path = join(request.workspace.artifact_dir, "request.json");
    await writeFile(path, JSON.stringify(request));
    return path;
  }
  async readResult(runId: string): Promise<unknown> {
    const ids = this.findingIds.get(runId) ?? [];
    return followUpResult({
      runId, branch: BRANCH, fixed: ids.filter((id) => !id.startsWith("comment-")), rejected: ids.filter((id) => id.startsWith("comment-")),
    });
  }
  async writeResult(_result: RunResult): Promise<void> {}
}

async function fixture(options: { runs?: Parameters<typeof autopilotLedger>[0]["runs"]; holdRun?: boolean; ci?: boolean } = {}) {
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const directory = await realpath(await mkdtemp(join(temporaryRoot, "aidd-e2e-follow-up-")));
  temporaryDirectories.push(directory);
  const config = controllerConfig(directory);
  await mkdir(config.repositoryWorkspaces["owner/repo"]!, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", config.repositoryWorkspaces["owner/repo"]!]);
  await run("git", ["-C", config.repositoryWorkspaces["owner/repo"]!, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
  const stateDirectory = join(directory, "production", "runs");
  const ledgers = new FileFollowUpLedgerStore(ledgerDirectory(directory, "production"));
  await ledgers.save(autopilotLedger(options.runs === undefined ? {} : { runs: options.runs }));
  const github = new InMemoryGitHub();
  const logRequests: string[] = [];
  // GitHub answers a job log request with one redirect to the log's storage.
  const logFetch = (async (url: string | URL | Request) => {
    logRequests.push(String(url));
    return logRequests.length % 2 === 1
      ? new Response(null, { status: 302, headers: { location: "https://logs.example.test/77" } })
      : new Response(`FAIL src/a.test.ts\nexpected 1 to be 2 ghp_${"x".repeat(36)}`, { status: 200 });
  }) as typeof globalThis.fetch;
  const issues = new RecordingIssues();
  const runner = new FollowUpRunner(directory, options.holdRun === true);
  let sequence = 1;
  const controller = new Controller({
    emergencyStop: () => activeEmergencyStopMessage(directory),
    issue: issues,
    runner,
    store: new FileRunStore(stateDirectory),
    artifacts: new RequestArtifacts(),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: config.runnerImage,
    adapterVersions: { issue: "e2e", runner: "e2e" },
    limits: config.limits,
    workspace: (_task, runId) => ({ branch: `aidd/${runId}`, artifact_dir: join(directory, "artifacts", runId) }),
    modelDataPolicy: () => config.repositoryModelDataPolicies["owner/repo"],
    followUps: {
      ledger: ledgers,
      pullRequests: new GitHubPullRequestSource({ repositories: config.repositories, transport: github }),
      policy: defaultFollowUpPolicy(config.limits.max_usd),
      ...(options.ci === true ? { ci: new GitHubWorkflowRuns({ transport: github, token: async () => "installation-token", fetch: logFetch }) } : {}),
    },
    createRunId: () => `run-${++sequence}`,
  });
  const system = () => ({
    controller,
    repositoryConfigs: fixedRepositoryConfigs(config.repositories),
    pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
    stateDirectory,
  });
  const workers: Array<Promise<unknown>> = [];
  const startWorker = async (runId: string): Promise<void> => {
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    workers.push(withRunLock(runLockPath(stateDirectory, runId), async () => {
      locked?.();
      await controller.advance(runId);
    }).finally(() => locked?.()));
    await acquired;
  };
  const quiet = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  return {
    github,
    logRequests,
    issues,
    runner,
    tick: () => runCli(["tick"], {
      load: async () => config,
      compose: system,
      verifyImages: async () => undefined,
      hostResources: async () => ({ cpus: 64, memoryBytes: 1024 ** 4 }),
      workers: startWorker,
      stdout: quiet(),
      stderr: quiet(),
    }),
    stop: (reason: string) => runCli(["stop", "--reason", reason], {
      load: async () => config, compose: system, stdout: quiet(), stderr: quiet(), lockWaitMs: 10_000, lockPollMs: 10,
    }),
    workersDone: async () => { await Promise.all(workers); },
    ledger: () => ledgers.load("owner/repo", 12),
    /** Makes the next tick poll the pull request again instead of waiting out the interval. */
    expirePoll: async () => {
      const ledger = (await ledgers.load("owner/repo", 12))!;
      const { last_polled_at: _polled, ...rest } = ledger;
      await ledgers.save(rest);
    },
    records: async (): Promise<RunRecord[]> => {
      const store = new FileRunStore(stateDirectory);
      const found: RunRecord[] = [];
      for (let index = 2; index <= sequence; index += 1) {
        const record = await store.load(`run-${index}`);
        if (record !== undefined) found.push(record);
      }
      return found;
    },
  };
}

function controllerConfig(dataDirectory: string): ControllerConfig {
  return {
    repositories: ["owner/repo"],
    githubApp: testGitHubApp(),
    runnerModelToken: "model-token",
    runnerModelAuthMode: "oauth",
    runnerImage: `sha256:${"a".repeat(64)}`,
    repositoryWorkspaces: { "owner/repo": join(dataDirectory, "source") },
    repositoryModelDataPolicies: { "owner/repo": { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" } },
    dataDirectory,
    egress: "allowlist",
    egressAllowlist: { deps: [], agent: [], publish: [] },
    proxyImage: `proxy@sha256:${"b".repeat(64)}`,
    containerRuntime: "/usr/bin/true",
    containerRuntimeArgv0: "true",
    containerCpus: 2,
    containerMemory: "1g",
    containerPidsLimit: 64,
    workspaceSize: "2g",
    tmpSize: "512m",
    outputSize: "768m",
    maxArtifactBytes: 64 * 1024 * 1024,
    maxBundleBytes: 512 * 1024 * 1024,
    maxArtifactFiles: 2000,
    ingestTimeoutSeconds: 120,
    maxConcurrentRuns: 1,
    limits: { max_usd: 10, max_wall_clock_seconds: 600, max_attempts: 1 },
  };
}

function run(command: string, arguments_: string[]): Promise<void> {
  return new Promise((resolveRun, reject) => {
    execFile(command, arguments_, (error) => error === null ? resolveRun() : reject(error));
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}
