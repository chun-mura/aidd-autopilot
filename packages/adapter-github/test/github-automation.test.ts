import { describe, expect, it } from "vitest";
import { GitHubIssueSource, GitHubWorkflowRuns, type GitHubRequest, type GitHubTransport } from "../src/github-issue-source.js";

const BOT = "aidd-autopilot[bot]";
const marker = (fire = "fire-1", id = "weekly", repository = "acme/widgets") => `<!-- aidd-automation:${repository}:${id}:${fire} -->`;

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: Array<{ name: string }>;
  user: { login: string; type: string };
  created_at: string;
}

const botIssue = (number: number, labels: string[], body = `b\n\n${marker()}`): FakeIssue => ({
  number,
  title: `#${number}`,
  body,
  labels: labels.map((name) => ({ name })),
  user: { login: BOT, type: "Bot" },
  created_at: "2026-11-30T00:00:00Z",
});

class ScriptedTransport implements GitHubTransport {
  readonly requests: GitHubRequest[] = [];
  issues: FakeIssue[] = [];
  created = 0;
  async request<T>(request: GitHubRequest): Promise<T> {
    this.requests.push(request);
    if (request.method === "GET" && request.path === "/repos/{owner}/{repo}/issues") {
      const label = request.parameters.labels;
      return this.issues.filter((issue) => issue.labels.some((entry) => entry.name === label)) as T;
    }
    if (request.method === "POST" && request.path === "/repos/{owner}/{repo}/issues") {
      this.created += 1;
      return { number: 100 + this.created } as T;
    }
    if (request.method === "GET" && request.path === "/repos/{owner}/{repo}/issues/{issue_number}") {
      return this.issues.find((issue) => issue.number === request.parameters.issue_number) as T;
    }
    if (request.method === "PATCH") return {} as T;
    throw new Error(`unexpected ${request.method} ${request.path}`);
  }
}

const source = (transport: GitHubTransport) => new GitHubIssueSource({ repositories: ["acme/widgets"], transport, automationAuthor: async () => BOT });

describe("automation Issues", () => {
  it("marks a queued Issue as an automation Issue only when the App bot wrote it with the marker", async () => {
    const http = new ScriptedTransport();
    http.issues = [
      botIssue(1, ["aidd:run", "aidd:automation"]),
      { ...botIssue(2, ["aidd:run"]), user: { login: "mallory", type: "User" } },
      { ...botIssue(3, ["aidd:run"]), user: { login: "other-app[bot]", type: "Bot" } },
      botIssue(4, ["aidd:run"], `b\n\n${marker("fire-2", "weekly", "acme/other")}`),
    ];

    const queued = await source(http).listQueued();

    expect(queued.map((task) => [task.issue_number, task.origin])).toEqual([
      [1, { kind: "automation", automation_id: "weekly", fire_id: "fire-1" }],
      [2, undefined],
      [3, undefined],
      [4, undefined],
    ]);
  });

  it("never marks an Issue without an automation author configured", async () => {
    const http = new ScriptedTransport();
    http.issues = [botIssue(1, ["aidd:run"])];
    expect((await new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http }).listQueued())[0]?.origin).toBeUndefined();
  });

  it("lists pending automation Issues: not those that reached a pull request, and only the bot's", async () => {
    const http = new ScriptedTransport();
    http.issues = [
      botIssue(1, ["aidd:automation", "aidd:running"]),
      botIssue(2, ["aidd:automation", "aidd:done"]),
      botIssue(3, ["aidd:automation", "aidd:split-proposed"]),
      { ...botIssue(4, ["aidd:automation"]), user: { login: "mallory", type: "User" } },
    ];

    expect(await source(http).listPendingAutomationIssues("acme/widgets")).toEqual([{ issue_number: 1, automation_id: "weekly", fire_id: "fire-1" }]);
    expect(http.requests[0]?.parameters).toMatchObject({ labels: "aidd:automation", state: "open" });
  });

  it("opens the Issue with aidd:run, aidd:automation, and the marker", async () => {
    const http = new ScriptedTransport();

    const number = await source(http).createAutomationIssue({
      repository: "acme/widgets", automation_id: "weekly", fire_id: "fire-1", title: "t", body: "b", created_after: "2026-11-30T00:00:00Z",
    });

    expect(number).toBe(101);
    expect(http.requests.at(-1)).toMatchObject({
      method: "POST",
      parameters: { owner: "acme", repo: "widgets", title: "t", body: `b\n\n${marker()}`, labels: ["aidd:run", "aidd:automation"] },
    });
    expect(http.requests[0]?.parameters).toMatchObject({ labels: "aidd:automation", state: "all", since: "2026-11-30T00:00:00Z" });
  });

  it("returns the Issue an earlier attempt of the same fire opened instead of opening a second", async () => {
    const http = new ScriptedTransport();
    http.issues = [
      { ...botIssue(7, ["aidd:automation"]), user: { login: "mallory", type: "User" } },
      botIssue(8, ["aidd:automation"]),
    ];

    const number = await source(http).createAutomationIssue({
      repository: "acme/widgets", automation_id: "weekly", fire_id: "fire-1", title: "t", body: "b", created_after: "2026-11-30T00:00:00Z",
    });

    expect(number).toBe(8);
    expect(http.created).toBe(0);
  });

  it("keeps the automation label when the state label changes", async () => {
    const http = new ScriptedTransport();
    http.issues = [botIssue(1, ["aidd:run", "aidd:automation", "aidd:size-S"])];

    await source(http).markRunning({ provider: "github", repository: "acme/widgets", issue_number: 1 });

    expect(http.requests.at(-1)).toMatchObject({ method: "PATCH", parameters: { labels: ["aidd:automation", "aidd:size-S", "aidd:running"] } });
  });
});

describe("GitHubWorkflowRuns", () => {
  it("lists completed push runs of the branch, keeping only well-formed ones of that branch and event", async () => {
    const requests: GitHubRequest[] = [];
    const transport: GitHubTransport = {
      request: async <T>(request: GitHubRequest): Promise<T> => {
        requests.push(request);
        return {
          workflow_runs: [
            { id: 9, name: "ci", conclusion: "failure", head_sha: "a".repeat(40), head_branch: "main", event: "push", status: "completed" },
            { id: 8, name: "ci", conclusion: "failure", head_sha: "a".repeat(40), head_branch: "feature", event: "push", status: "completed" },
            { id: 7, name: "ci", conclusion: "failure", head_sha: "a".repeat(40), head_branch: "main", event: "pull_request", status: "completed" },
            { id: "6", name: "ci", head_branch: "main", event: "push", status: "completed" },
            { id: 5, name: "lint", conclusion: null, head_branch: "main", event: "push", status: "completed" },
          ],
        } as T;
      },
    };

    expect(await new GitHubWorkflowRuns({ transport }).listCompletedRuns({ repository: "acme/widgets", branch: "main" })).toEqual([
      { id: 9, name: "ci", conclusion: "failure", head_sha: "a".repeat(40) },
      { id: 5, name: "lint", conclusion: null, head_sha: "" },
    ]);
    expect(requests[0]).toMatchObject({
      method: "GET",
      path: "/repos/{owner}/{repo}/actions/runs",
      parameters: { owner: "acme", repo: "widgets", branch: "main", event: "push", status: "completed" },
    });
  });

  it("lists the failed job names of a run's latest attempt", async () => {
    const transport: GitHubTransport = {
      request: async <T>(): Promise<T> => ({
        jobs: [
          { name: "unit", conclusion: "failure" },
          { name: "lint", conclusion: "success" },
          { name: "e2e", conclusion: "timed_out" },
          { conclusion: "failure" },
        ],
      }) as T,
    };
    expect(await new GitHubWorkflowRuns({ transport }).listFailedJobNames({ repository: "acme/widgets", run_id: 9 })).toEqual(["unit", "e2e"]);
  });
});
