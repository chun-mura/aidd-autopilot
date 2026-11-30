import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  Controller,
  resolveRepositoryConfig,
  type IssueContext,
  type IssueSource,
  type KnowledgePullRequestSource,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunStore,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { GitHubIssueSource, type GitHubRequest, type GitHubTransport } from "@aidd-autopilot/adapter-github";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import { describe, expect, it } from "vitest";

// A succeeded run of a repository that opted into knowledge proposals, from dispatch to done, through the real
// GitHub adapter against a recording transport. The controller is the only GitHub writer, and nothing approves or merges.

const hostLimits = { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 };
const result: RunResult = {
  schema_version: 1,
  run_id: "run-1",
  status: "succeeded",
  finished_at: "2026-08-01T00:00:00.000Z",
  artifacts: {
    branch: "aidd/issue-1",
    pr_title: "変更する (#1)",
    pr_body: "PR本文",
    knowledge_branch: "aidd/issue-1-knowledge",
    knowledge_files: JSON.stringify([{ path: "CLAUDE.md", added_lines: 2 }]),
    knowledge_summary: "lint のコマンドの違いを足す",
  },
};

async function run(options: { repositoryEnabled: boolean; hostEnabled: boolean }) {
  const transport = new RecordingTransport();
  const github = new GitHubIssueSource({ repositories: ["owner/repo"], transport });
  const store = new Store();
  const artifacts = new Artifacts();
  const resolution = resolveRepositoryConfig({
    hostLimits,
    hostMaxConcurrentRuns: 1,
    snapshot: { default_branch: "main", file: { kind: "present", blob_sha: "b", text: JSON.stringify({ schema_version: 1, knowledge: { enabled: options.repositoryEnabled } }) } },
  });
  const controller = new Controller({
    issue: new Issue(github),
    knowledge: { enabled: options.hostEnabled, pullRequests: github satisfies KnowledgePullRequestSource },
    runner: new Runner(),
    store,
    artifacts,
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: `sha256:${"0".repeat(64)}`,
    adapterVersions: { issue: "fixture-1", runner: "fixture-1" },
    limits: hostLimits,
    repositoryConfig: () => resolution,
    workspace: (_task, runId) => ({ branch: "aidd/issue-1", artifact_dir: `/artifacts/${runId}` }),
    createRunId: () => "run-1",
    modelDataPolicy: () => ({ classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" }),
    splitMessages: aiddSplitMessages,
    now: () => new Date("2026-08-01T00:00:00.000Z"),
  });
  for (const runId of await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 })) await controller.advance(runId);
  return { transport, store, artifacts };
}

describe("knowledge proposals end to end", () => {
  it("opens the work pull request and a separate aidd:knowledge pull request, and never approves or merges", async () => {
    const { transport, store, artifacts } = await run({ repositoryEnabled: true, hostEnabled: true });

    expect(artifacts.requests[0]?.knowledge).toMatchObject({ enabled: true, paths: ["CLAUDE.md", "AGENTS.md"] });
    const created = transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/pulls"));
    expect(created.map((request) => request.parameters.head)).toEqual(["aidd/issue-1", "aidd/issue-1-knowledge"]);
    expect(created[1]?.parameters).toMatchObject({ base: "main", title: "知見: #1" });
    expect(transport.requests).toContainEqual(expect.objectContaining({
      method: "POST", path: "/repos/{owner}/{repo}/issues/{issue_number}/labels", parameters: expect.objectContaining({ issue_number: 2, labels: ["aidd:knowledge"] }),
    }));
    expect(transport.requests.some((request) => /reviews|merge/.test(request.path) || request.method === "PUT")).toBe(false);
    expect(store.latest()).toMatchObject({ state: "succeeded", knowledge_pull_request: { url: "https://github.com/owner/repo/pull/2" } });
  });

  it.each([
    ["the repository has not opted in", { repositoryEnabled: false, hostEnabled: true }],
    ["the host has not opted in", { repositoryEnabled: true, hostEnabled: false }],
  ])("opens only the work pull request when %s", async (_name, options) => {
    const { transport, artifacts, store } = await run(options);

    expect(artifacts.requests[0]?.knowledge?.enabled).toBe(false);
    expect(transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/pulls"))).toHaveLength(1);
    expect(store.latest()?.state).toBe("succeeded");
  });
});

class RecordingTransport implements GitHubTransport {
  readonly requests: GitHubRequest[] = [];
  private pulls: Array<{ html_url: string; number: number; body: string; head: string }> = [];

  async request<T>(request: GitHubRequest): Promise<T> {
    this.requests.push(request);
    const { method, path, parameters } = request;
    if (method === "GET" && path === "/repos/{owner}/{repo}/issues") return [] as T;
    if (method === "GET" && path.endsWith("/pulls")) return this.pulls.filter((pull) => `owner:${pull.head}` === parameters.head) as T;
    if (method === "POST" && path.endsWith("/pulls")) {
      const number = this.pulls.length + 1;
      const pull = { html_url: `https://github.com/owner/repo/pull/${number}`, number, body: String(parameters.body), head: String(parameters.head) };
      this.pulls.push(pull);
      return pull as T;
    }
    if (method === "POST" && path.endsWith("/labels")) return [] as T;
    throw new Error(`Unhandled request: ${method} ${path}`);
  }
}

/** The Issue side stays in memory; pull requests go through the real adapter. */
class Issue implements IssueSource {
  private readonly task: TaskRef = { provider: "github", repository: "owner/repo", issue_number: 1 };
  constructor(private readonly github: GitHubIssueSource) {}
  async listQueued(): Promise<TaskRef[]> { return [this.task]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "fixture", body: "fixture", comments: [] }; }
  async markRunning(): Promise<void> {}
  async markQueued(): Promise<void> {}
  async markNeedsInfo(): Promise<void> {}
  async markBlocked(): Promise<void> {}
  publishPullRequest(task: TaskRef, input: PullRequestInput): Promise<string> { return this.github.publishPullRequest(task, input); }
  async markDone(): Promise<void> {}
  async markSplitProposed(): Promise<void> {}
}

class Store implements RunStore {
  private readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return this.records.get(runId); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
  latest(): RunRecord | undefined { return [...this.records.values()].at(-1); }
}

class Artifacts implements RunArtifacts {
  readonly requests: RunRequest[] = [];
  async writeRequest(request: RunRequest): Promise<string> { this.requests.push(request); return `/artifacts/${request.run_id}/request.json`; }
  async readResult(): Promise<unknown> { return result; }
  async writeResult(): Promise<void> {}
}

class Runner implements RunnerLauncher {
  async launch(): Promise<{ run_id: string }> { return { run_id: "run-1" }; }
  async collect(): Promise<unknown> { return result; }
  async cleanup(): Promise<void> {}
}
