import { describe, expect, it } from "vitest";
import type { PullRequestInput, TaskRef } from "@aidd-autopilot/core";
import {
  GitHubIssueSource,
  type GitHubRequest,
  type GitHubTransport,
} from "../src/github-issue-source.js";

const task: TaskRef = {
  provider: "github",
  repository: "acme/widgets",
  issue_number: 42,
};

const pullRequestInput: PullRequestInput = {
  branch: "aidd/issue-42",
  title: "Resolve widget issue",
  body: "Implements the requested widget behavior.",
  idempotency_key: "run-42",
};

describe("GitHubIssueSource", () => {
  it("lists queued GitHub Issues without treating pull requests as Issues", async () => {
    const http = new FakeGitHubTransport();
    http.issues = [
      issue(42, "Queued task"),
      { ...issue(99, "Not an Issue"), pull_request: { url: "https://api.github.test/pulls/99" } },
    ];
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await expect(adapter.listQueued()).resolves.toEqual([{
      provider: "github",
      repository: "acme/widgets",
      issue_number: 42,
      display_name: "Queued task",
    }]);
    expect(http.requests).toContainEqual(expect.objectContaining({
      method: "GET",
      path: "/repos/{owner}/{repo}/issues",
      parameters: expect.objectContaining({ owner: "acme", repo: "widgets", labels: "aidd:run" }),
    }));
  });

  it("fetches the Issue title, body, and complete comment author names", async () => {
    const http = new FakeGitHubTransport();
    http.issue = issue(42, "Broken widget", "Steps to reproduce");
    http.comments = [
      { user: { login: "octocat" }, body: "I can reproduce this." },
      { user: null, body: null },
    ];
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await expect(adapter.fetchContext(task)).resolves.toEqual({
      title: "Broken widget",
      body: "Steps to reproduce",
      comments: [
        { author: "octocat", body: "I can reproduce this." },
        { author: "ghost", body: "" },
      ],
    });
  });

  it("atomically removes prior aidd state labels before marking running", async () => {
    const http = new FakeGitHubTransport();
    http.issue = {
      ...issue(42, "Queued task"),
      labels: [
        { name: "bug" },
        { name: "aidd:run" },
        { name: "aidd:blocked" },
        { name: "aidd:size-m" },
      ],
    };
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await adapter.markRunning(task);

    expect(http.requests).toContainEqual(expect.objectContaining({
      method: "PATCH",
      path: "/repos/{owner}/{repo}/issues/{issue_number}",
      parameters: expect.objectContaining({
        issue_number: 42,
        labels: ["bug", "aidd:size-m", "aidd:running"],
      }),
    }));
  });

  it("posts marker-tagged questions before marking the Issue needs-info", async () => {
    const http = new FakeGitHubTransport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await adapter.markNeedsInfo(task, ["Which Node version?", "Can this change the API?"]);

    expect(http.commentBodies).toEqual([
      "Which Node version?\n\nCan this change the API?\n\n<!-- aidd-autopilot --> <!-- aidd-autopilot:question -->",
    ]);
    expect(http.replacedLabels.at(-1)).toContain("aidd:needs-info");
  });

  it("posts marker-tagged failure details before marking the Issue blocked", async () => {
    const http = new FakeGitHubTransport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await adapter.markBlocked(task, "Runner launch failed");

    expect(http.commentBodies).toEqual(["Runner launch failed\n\n<!-- aidd-autopilot -->"]);
    expect(http.replacedLabels.at(-1)).toContain("aidd:blocked");
  });

  it("creates a PR once when the durable idempotency marker already exists", async () => {
    const http = new FakeGitHubTransport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    const firstUrl = await adapter.publishPullRequest(task, pullRequestInput);
    const secondUrl = await adapter.publishPullRequest(task, pullRequestInput);

    expect(firstUrl).toBe("https://github.test/acme/widgets/pull/7");
    expect(secondUrl).toBe(firstUrl);
    expect(http.createPullRequestCalls).toBe(1);
    expect(http.createdPullRequestBodies).toEqual([
      "Implements the requested widget behavior.\n\n<!-- aidd-autopilot:run:run-42 -->",
    ]);
  });

  it("marks done with the persisted pull request URL in a marker-tagged comment", async () => {
    const http = new FakeGitHubTransport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await adapter.markDone(task, "https://github.test/acme/widgets/pull/7");

    expect(http.commentBodies).toEqual([
      "Pull request: https://github.test/acme/widgets/pull/7\n\n<!-- aidd-autopilot -->",
    ]);
    expect(http.replacedLabels.at(-1)).toContain("aidd:done");
  });
});

function issue(number: number, title: string, body = "") {
  return {
    number,
    title,
    body,
    labels: [{ name: "aidd:run" }],
  };
}

class FakeGitHubTransport implements GitHubTransport {
  readonly requests: GitHubRequest[] = [];
  readonly commentBodies: string[] = [];
  readonly replacedLabels: string[][] = [];
  readonly createdPullRequestBodies: string[] = [];
  createPullRequestCalls = 0;
  issues: Array<ReturnType<typeof issue> & { pull_request?: { url: string } }> = [];
  issue = issue(42, "Queued task");
  comments: Array<{ user: { login: string } | null; body: string | null }> = [];
  pulls: Array<{ html_url: string; body: string | null }> = [];

  async request<T>(request: GitHubRequest): Promise<T> {
    this.requests.push(request);
    if (request.method === "GET" && request.path === "/repos/{owner}/{repo}/issues" && request.parameters.issue_number === undefined) {
      return this.issues as T;
    }
    if (request.method === "GET" && request.path.endsWith("/comments")) return this.comments as T;
    if (request.method === "GET" && request.path.endsWith("/pulls")) return this.pulls as T;
    if (request.method === "GET" && request.path.includes("issues/{issue_number}")) return this.issue as T;
    if (request.method === "PATCH") {
      const labels = request.parameters.labels;
      if (!Array.isArray(labels) || !labels.every((label) => typeof label === "string")) {
        throw new Error("Expected replacement labels");
      }
      this.replacedLabels.push(labels);
      this.issue = { ...this.issue, labels: labels.map((name) => ({ name })) };
      return this.issue as T;
    }
    if (request.method === "POST" && request.path.endsWith("/comments")) {
      const body = request.parameters.body;
      if (typeof body !== "string") throw new Error("Expected comment body");
      this.commentBodies.push(body);
      return { html_url: `https://github.test/comment/${this.commentBodies.length}` } as T;
    }
    if (request.method === "POST" && request.path.endsWith("/pulls")) {
      const body = request.parameters.body;
      if (typeof body !== "string") throw new Error("Expected pull request body");
      this.createPullRequestCalls += 1;
      this.createdPullRequestBodies.push(body);
      const pull = { html_url: "https://github.test/acme/widgets/pull/7", body };
      this.pulls.push(pull);
      return pull as T;
    }
    throw new Error(`Unhandled request: ${request.method} ${request.path}`);
  }
}
