import type {
  PullRequestPolicySource,
  IssueContext,
  IssueSource,
  PullRequestInput,
  TaskRef,
} from "@aidd-autopilot/core";
import {
  OctokitGitHubTransport,
  type GitHubRequest,
  type GitHubTransport,
} from "./github-client.js";

const AGENT_MARKER = "<!-- aidd-autopilot -->";
const QUESTION_MARKER = "<!-- aidd-autopilot:question -->";
export const GITHUB_PULL_REQUEST_BASE_BRANCH = "main";

interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  labels: Array<string | { name?: string }>;
  pull_request?: unknown;
}

interface GitHubComment {
  user: { login?: string } | null;
  body: string | null;
  author_association?: string;
}

interface GitHubPullRequest {
  html_url: string;
  body: string | null;
}

export interface GitHubIssueSourceOptions {
  repositories: readonly string[];
  transport?: GitHubTransport;
  token?: string;
}

export interface GitHubBranchProtectionOptions {
  transport?: GitHubTransport;
  token?: string;
}

export class GitHubBranchProtection implements PullRequestPolicySource {
  private readonly transport: GitHubTransport;

  constructor(options: GitHubBranchProtectionOptions) {
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  async assertPullRequestRequired(repository: string, branch: string): Promise<void> {
    const { owner, repo } = parseRepository(repository);
    try {
      await this.transport.request<unknown>({
        method: "GET",
        path: "/repos/{owner}/{repo}/branches/{branch}",
        parameters: { owner, repo, branch },
      });
    } catch (error: unknown) {
      throw new Error(`Cannot verify target branch ${repository}:${branch}`, { cause: error });
    }

    let activeRules: unknown;
    try {
      activeRules = await this.transport.request<unknown>({
        method: "GET",
        path: "/repos/{owner}/{repo}/rules/branches/{branch}",
        parameters: { owner, repo, branch, per_page: 100 },
      });
    } catch (error: unknown) {
      throw new Error(`Cannot verify active branch rules for ${repository}:${branch}`, { cause: error });
    }
    if (!Array.isArray(activeRules)) {
      throw new Error(`GitHub returned invalid active branch rules for ${repository}:${branch}`);
    }
    for (const rule of activeRules) {
      if (!isPullRequestRule(rule)) continue;
      const rulesetId = rule.ruleset_id;
      if (!Number.isInteger(rulesetId)) continue;
      let ruleset: unknown;
      try {
        ruleset = await this.transport.request<unknown>({
          method: "GET",
          path: "/repos/{owner}/{repo}/rulesets/{ruleset_id}",
          parameters: { owner, repo, ruleset_id: rulesetId },
        });
      } catch (error: unknown) {
        throw new Error(`Cannot verify ruleset bypass actors for ${repository}:${branch}`, { cause: error });
      }
      if (isRecord(ruleset) && Array.isArray(ruleset.bypass_actors) && ruleset.bypass_actors.length === 0) return;
    }

    let classicProtection: unknown;
    try {
      classicProtection = await this.transport.request<unknown>({
        method: "GET",
        path: "/repos/{owner}/{repo}/branches/{branch}/protection",
        parameters: { owner, repo, branch },
      });
    } catch (error: unknown) {
      throw new Error(`Production dispatch requires pull requests without bypass actors on ${repository}:${branch}`, { cause: error });
    }
    if (!classicRequiresPullRequestsWithoutBypass(classicProtection)) {
      throw new Error(`Production dispatch requires pull requests without bypass actors on ${repository}:${branch}`);
    }
  }
}

export class GitHubIssueSource implements IssueSource {
  private readonly repositories: readonly string[];
  private readonly transport: GitHubTransport;

  constructor(options: GitHubIssueSourceOptions) {
    if (options.repositories.length === 0) throw new Error("At least one GitHub repository is required");
    options.repositories.forEach(parseRepository);
    this.repositories = [...new Set(options.repositories)];
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  async listQueued(): Promise<TaskRef[]> {
    return this.listByLabel("aidd:run");
  }

  async listResumable(): Promise<TaskRef[]> {
    const resumable: TaskRef[] = [];
    for (const task of await this.listByLabel("aidd:needs-info")) {
      const comments = await this.listComments(task);
      let lastQuestion = -1;
      comments.forEach((comment, index) => {
        if (comment.body?.includes(QUESTION_MARKER) === true) lastQuestion = index;
      });
      const latest = comments.at(-1);
      if (lastQuestion >= 0 && lastQuestion < comments.length - 1 && latest !== undefined
        && latest.body !== null && latest.body.trim().length > 0
        && !latest.body.includes(AGENT_MARKER)
        && isTrustedAssociation(latest.author_association)) {
        resumable.push(task);
      }
    }
    return resumable;
  }

  async questionRoundCount(task: TaskRef): Promise<number> {
    return (await this.listComments(task)).filter((comment) => comment.body?.includes(QUESTION_MARKER) === true).length;
  }

  private async listByLabel(label: "aidd:run" | "aidd:needs-info"): Promise<TaskRef[]> {
    const queued: TaskRef[] = [];
    for (const repository of this.repositories) {
      const { owner, repo } = parseRepository(repository);
      for (let page = 1; ; page += 1) {
        const issues = await this.transport.request<GitHubIssue[]>({
          method: "GET",
          path: "/repos/{owner}/{repo}/issues",
          parameters: { owner, repo, labels: label, state: "open", per_page: 100, page },
        });
        for (const issue of issues) {
          if (issue.pull_request !== undefined) continue;
          const task: TaskRef = { provider: "github", repository, issue_number: issue.number, display_name: issue.title };
          const sizes = sizeLabels(issue.labels);
          if (sizes.length > 1) {
            // One Issue with bad labels must not stop the listing for every other Issue.
            await this.flagConflictingSize(task);
            continue;
          }
          const size = sizes[0];
          queued.push({
            provider: "github",
            repository,
            issue_number: issue.number,
            display_name: issue.title,
            ...(size === undefined ? {} : { size }),
          });
        }
        if (issues.length < 100) break;
      }
    }
    return queued;
  }

  /**
   * Moves an Issue with conflicting size labels to blocked, so it is not listed again. The notice is
   * best effort: if GitHub refuses it, the Issue is still excluded from this listing and the next
   * tick tries again.
   */
  private async flagConflictingSize(task: TaskRef): Promise<void> {
    try {
      await this.markBlocked(
        task,
        "Issue has conflicting size labels (aidd:size-*). Keep exactly one size label, then requeue.",
        `size-conflict:${task.repository}:${task.issue_number}`,
      );
    } catch {
      // Intentionally silent: the listing continues for the other Issues.
    }
  }

  async fetchContext(task: TaskRef): Promise<IssueContext> {
    const parameters = this.taskParameters(task);
    const [issue, comments] = await Promise.all([
      this.transport.request<GitHubIssue>({
        method: "GET",
        path: "/repos/{owner}/{repo}/issues/{issue_number}",
        parameters,
      }),
      this.listComments(task),
    ]);
    return {
      title: issue.title,
      body: issue.body ?? "",
      comments: comments.map((comment) => ({
        author: comment.user?.login ?? "ghost",
        body: comment.body ?? "",
      })).filter((_comment, index) => isTrustedAssociation(comments[index]?.author_association)),
    };
  }

  markRunning(task: TaskRef): Promise<void> {
    return this.replaceStateLabel(task, "aidd:running");
  }

  markQueued(task: TaskRef): Promise<void> {
    return this.replaceStateLabel(task, "aidd:run");
  }

  async markNeedsInfo(task: TaskRef, questions: string[], idempotencyKey: string): Promise<void> {
    const marker = stateMarker(idempotencyKey, "needs-info");
    await this.postStateComment(task, `${questions.join("\n\n")}\n\n${AGENT_MARKER} ${QUESTION_MARKER} ${marker}`, marker);
    await this.replaceStateLabel(task, "aidd:needs-info");
  }

  async markBlocked(task: TaskRef, message: string, idempotencyKey: string): Promise<void> {
    const marker = stateMarker(idempotencyKey, "blocked");
    await this.postStateComment(task, `${message}\n\n${AGENT_MARKER} ${marker}`, marker);
    await this.replaceStateLabel(task, "aidd:blocked");
  }

  async publishPullRequest(task: TaskRef, input: PullRequestInput): Promise<string> {
    const { owner, repo } = this.taskRepository(task);
    const marker = `<!-- aidd-autopilot:run:${encodeURIComponent(input.idempotency_key)} -->`;
    for (let page = 1; ; page += 1) {
      const existing = await this.transport.request<GitHubPullRequest[]>({
        method: "GET",
        path: "/repos/{owner}/{repo}/pulls",
        parameters: {
          owner,
          repo,
          state: "all",
          head: `${owner}:${input.branch}`,
          per_page: 100,
          page,
        },
      });
      const matching = existing.find((pullRequest) => pullRequest.body?.includes(marker) === true);
      if (matching !== undefined) return matching.html_url;
      if (existing.length < 100) break;
    }

    const created = await this.transport.request<GitHubPullRequest>({
      method: "POST",
      path: "/repos/{owner}/{repo}/pulls",
      parameters: {
        owner,
        repo,
        head: input.branch,
        base: GITHUB_PULL_REQUEST_BASE_BRANCH,
        title: input.title,
        body: `${input.body}\n\n${marker}`,
      },
    });
    return created.html_url;
  }

  async markDone(task: TaskRef, pullRequestUrl: string, idempotencyKey: string): Promise<void> {
    const marker = stateMarker(idempotencyKey, "done");
    await this.postStateComment(task, `Pull request: ${pullRequestUrl}\n\n${AGENT_MARKER} ${marker}`, marker);
    await this.replaceStateLabel(task, "aidd:done");
  }

  private async replaceStateLabel(task: TaskRef, target: string): Promise<void> {
    const parameters = this.taskParameters(task);
    const issue = await this.transport.request<GitHubIssue>({
      method: "GET",
      path: "/repos/{owner}/{repo}/issues/{issue_number}",
      parameters,
    });
    const retained = issue.labels
      .map(labelName)
      .filter((name): name is string => name !== undefined && !isAiddStateLabel(name));
    await this.transport.request<GitHubIssue>({
      method: "PATCH",
      path: "/repos/{owner}/{repo}/issues/{issue_number}",
      parameters: { ...parameters, labels: [...retained, target] },
    });
  }

  private async postComment(task: TaskRef, body: string): Promise<void> {
    await this.transport.request<{ html_url: string }>({
      method: "POST",
      path: "/repos/{owner}/{repo}/issues/{issue_number}/comments",
      parameters: { ...this.taskParameters(task), body },
    });
  }

  private async postStateComment(task: TaskRef, body: string, marker: string): Promise<void> {
    const existing = await this.listComments(task);
    if (existing.some((comment) => comment.body?.includes(marker) === true)) return;
    await this.postComment(task, body);
  }

  private async listComments(task: TaskRef): Promise<GitHubComment[]> {
    const comments: GitHubComment[] = [];
    const parameters = this.taskParameters(task);
    for (let page = 1; ; page += 1) {
      const current = await this.transport.request<GitHubComment[]>({
        method: "GET",
        path: "/repos/{owner}/{repo}/issues/{issue_number}/comments",
        parameters: { ...parameters, per_page: 100, page },
      });
      comments.push(...current);
      if (current.length < 100) return comments;
    }
  }

  private taskParameters(task: TaskRef): Record<string, unknown> {
    const { owner, repo } = this.taskRepository(task);
    return { owner, repo, issue_number: task.issue_number };
  }

  private taskRepository(task: TaskRef): { owner: string; repo: string } {
    if (task.provider !== "github") throw new Error(`Unsupported Issue provider: ${task.provider}`);
    if (!this.repositories.includes(task.repository)) {
      throw new Error(`GitHub repository is not configured: ${task.repository}`);
    }
    return parseRepository(task.repository);
  }
}

function parseRepository(repository: string): { owner: string; repo: string } {
  const components = repository.split("/");
  const owner = components[0];
  const repo = components[1];
  if (components.length !== 2 || owner === undefined || owner.length === 0 || repo === undefined || repo.length === 0) {
    throw new Error(`Invalid GitHub repository: ${repository}`);
  }
  return { owner, repo };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPullRequestRule(value: unknown): value is Record<string, unknown> & { type: "pull_request" } {
  return isRecord(value) && value.type === "pull_request";
}

function classicRequiresPullRequestsWithoutBypass(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.enforce_admins) || value.enforce_admins.enabled !== true
    || !isRecord(value.required_pull_request_reviews)) return false;
  const allowances = value.required_pull_request_reviews.bypass_pull_request_allowances;
  if (allowances === undefined) return true;
  if (!isRecord(allowances)) return false;
  return [allowances.users, allowances.teams, allowances.apps]
    .every((actors) => Array.isArray(actors) && actors.length === 0);
}

function labelName(label: string | { name?: string }): string | undefined {
  return typeof label === "string" ? label : label.name;
}

function isAiddStateLabel(label: string): boolean {
  return label.startsWith("aidd:") && !label.startsWith("aidd:size-");
}

function isTrustedAssociation(association: string | undefined): boolean {
  return association === "OWNER" || association === "MEMBER" || association === "COLLABORATOR";
}

/** Distinct size labels, case-insensitively. More than one means the Issue is in conflict. */
function sizeLabels(labels: GitHubIssue["labels"]): Array<"S" | "M" | "L"> {
  return [...new Set(labels.flatMap((label) => {
    const match = /^aidd:size-([sml])$/i.exec(labelName(label) ?? "");
    return match?.[1] === undefined ? [] : [match[1].toUpperCase() as "S" | "M" | "L"];
  }))];
}

function stateMarker(idempotencyKey: string, state: "needs-info" | "blocked" | "done"): string {
  if (idempotencyKey.length === 0) throw new Error("State update idempotency key is required");
  return `<!-- aidd-autopilot:run:${encodeURIComponent(idempotencyKey)}:${state} -->`;
}

export type { GitHubRequest, GitHubTransport } from "./github-client.js";
