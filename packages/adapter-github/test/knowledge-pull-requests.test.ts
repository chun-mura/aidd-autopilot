import { describe, expect, it } from "vitest";
import type { PullRequestInput, TaskRef } from "@aidd-autopilot/core";
import { GitHubIssueSource, type GitHubRequest, type GitHubTransport } from "../src/github-issue-source.js";

const task: TaskRef = { provider: "github", repository: "acme/widgets", issue_number: 42 };
const input: PullRequestInput = { branch: "aidd/issue-42-knowledge", base: "main", title: "知見: #42", body: "本文", idempotency_key: "run-42:knowledge" };

class Transport implements GitHubTransport {
  readonly requests: GitHubRequest[] = [];
  pulls: Array<{ html_url: string; number: number; body: string | null }> = [];
  issues: Array<{ number: number; pull_request?: unknown }> = [];
  comments: Array<{ body: string }> = [];

  async request<T>(request: GitHubRequest): Promise<T> {
    this.requests.push(request);
    const { method, path, parameters } = request;
    if (method === "GET" && path === "/repos/{owner}/{repo}/issues") return (parameters.page === 1 ? this.issues : []) as T;
    if (method === "GET" && path.endsWith("/pulls")) return this.pulls as T;
    if (method === "POST" && path.endsWith("/pulls")) {
      const pull = { html_url: "https://github.com/acme/widgets/pull/9", number: 9, body: String(parameters.body) };
      this.pulls.push(pull);
      return pull as T;
    }
    if (method === "POST" && path.endsWith("/labels")) return [] as T;
    if (method === "GET" && path.endsWith("/comments")) return this.comments as T;
    if (method === "POST" && path.endsWith("/comments")) {
      this.comments.push({ body: String(parameters.body) });
      return {} as T;
    }
    throw new Error(`Unhandled request: ${method} ${path}`);
  }
}

describe("GitHubIssueSource knowledge pull requests", () => {
  it("counts only open pull requests that carry the aidd:knowledge label", async () => {
    const http = new Transport();
    http.issues = [{ number: 1, pull_request: {} }, { number: 2 }, { number: 3, pull_request: {} }];
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await expect(adapter.countOpenKnowledgePullRequests("acme/widgets")).resolves.toBe(2);
    expect(http.requests[0]?.parameters).toMatchObject({ owner: "acme", repo: "widgets", labels: "aidd:knowledge", state: "open" });
    await expect(adapter.countOpenKnowledgePullRequests("other/repo")).rejects.toThrow("not configured");
  });

  it("opens the pull request once and labels it aidd:knowledge, never approving or merging", async () => {
    const http = new Transport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    const first = await adapter.publishKnowledgePullRequest(task, input);
    const second = await adapter.publishKnowledgePullRequest(task, input);

    expect(first).toBe("https://github.com/acme/widgets/pull/9");
    expect(second).toBe(first);
    expect(http.requests.filter((request) => request.method === "POST" && request.path.endsWith("/pulls"))).toHaveLength(1);
    expect(http.requests.filter((request) => request.path.endsWith("/labels")).map((request) => request.parameters))
      .toEqual([1, 2].map(() => ({ owner: "acme", repo: "widgets", issue_number: 9, labels: ["aidd:knowledge"] })));
    expect(http.requests.some((request) => /reviews|merge/.test(request.path))).toBe(false);
  });

  it("comments on the work pull request once per key, and refuses a URL of another repository", async () => {
    const http = new Transport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await adapter.commentOnPullRequest(task, "https://github.com/acme/widgets/pull/7", "失敗", "run-42:knowledge-failed");
    await adapter.commentOnPullRequest(task, "https://github.com/acme/widgets/pull/7", "失敗", "run-42:knowledge-failed");

    expect(http.comments).toHaveLength(1);
    expect(http.requests.find((request) => request.method === "POST")?.parameters).toMatchObject({ issue_number: 7 });
    await expect(adapter.commentOnPullRequest(task, "https://github.com/evil/widgets/pull/7", "x", "k")).rejects.toThrow("does not belong");
  });
});
