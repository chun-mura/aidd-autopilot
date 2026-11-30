import {
  MAX_FOLLOW_UP_FINDING_BODY,
  MAX_FOLLOW_UP_FINDINGS,
  type ChangesRequestedReview,
  type FollowUpFinding,
  type PullRequestSnapshot,
  type PullRequestSource,
} from "@aidd-autopilot/core";
import { OctokitGitHubTransport, type GitHubTokenProvider, type GitHubTransport } from "./github-client.js";
import { isRecord, parseRepository } from "./repository.js";

const AGENT_MARKER = "<!-- aidd-autopilot -->";
const RUNNING_LABEL = "aidd:running";

interface GitHubReview {
  id: number;
  user: { login?: string } | null;
  body: string | null;
  state: string;
  author_association?: string;
}

interface GitHubReviewComment {
  id: number;
  user: { login?: string } | null;
  body: string | null;
  path?: string | null;
  line?: number | null;
  original_line?: number | null;
}

interface GitHubComment {
  body: string | null;
}

export interface GitHubPullRequestSourceOptions {
  repositories: readonly string[];
  transport?: GitHubTransport;
  token?: GitHubTokenProvider;
}

/**
 * The controller's view of its own pull requests. Only the controller token is used: the runner never reads reviews
 * or writes comments. Every review and comment it returns comes from a trusted association, and what it posts
 * carries an idempotency marker so a replay posts nothing twice.
 */
export class GitHubPullRequestSource implements PullRequestSource {
  private readonly repositories: readonly string[];
  private readonly transport: GitHubTransport;

  constructor(options: GitHubPullRequestSourceOptions) {
    options.repositories.forEach(parseRepository);
    this.repositories = [...new Set(options.repositories)];
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  async readPullRequest(repository: string, number: number): Promise<PullRequestSnapshot> {
    const value = await this.transport.request<unknown>({
      method: "GET",
      path: "/repos/{owner}/{repo}/pulls/{pull_number}",
      parameters: { ...this.repository(repository), pull_number: number },
    });
    if (!isRecord(value) || !isRecord(value.head) || !isRecord(value.base) || typeof value.head.sha !== "string"
      || typeof value.head.ref !== "string" || typeof value.base.ref !== "string" || typeof value.base.sha !== "string"
      || typeof value.html_url !== "string" || (value.state !== "open" && value.state !== "closed")) {
      throw new Error(`GitHub returned an invalid pull request for ${repository}#${number}`);
    }
    const headRepository = isRecord(value.head.repo) && typeof value.head.repo.full_name === "string" ? value.head.repo.full_name : null;
    return {
      number,
      url: value.html_url,
      state: value.state,
      merged: value.merged === true,
      head: { ref: value.head.ref, sha: value.head.sha, repository: headRepository },
      base: { ref: value.base.ref, sha: value.base.sha },
      // null while GitHub computes it; treated like "unknown".
      mergeable_state: typeof value.mergeable_state === "string" ? value.mergeable_state : "unknown",
    };
  }

  async listChangesRequestedReviews(repository: string, number: number): Promise<ChangesRequestedReview[]> {
    return (await this.requestingReviews(repository, number)).map((review) => ({ id: review.id, author: review.author }));
  }

  async readReviewFindings(repository: string, number: number, reviewIds: readonly number[]): Promise<FollowUpFinding[]> {
    const findings: FollowUpFinding[] = [];
    for (const review of (await this.requestingReviews(repository, number)).filter((candidate) => reviewIds.includes(candidate.id))) {
      if (findings.length >= MAX_FOLLOW_UP_FINDINGS) break;
      findings.push({ id: `review-${review.id}`, kind: "review", author: review.author, body: bounded(review.body) });
      for (const comment of await this.reviewComments(repository, number, review.id)) {
        if (findings.length >= MAX_FOLLOW_UP_FINDINGS) break;
        // A review's comments are its author's; anything else is not part of the trusted review.
        if (comment.user?.login !== review.author) continue;
        const line = comment.line ?? comment.original_line;
        findings.push({
          id: `comment-${comment.id}`,
          kind: "review_comment",
          author: review.author,
          ...(typeof comment.path === "string" && comment.path.length > 0 ? { path: comment.path } : {}),
          ...(Number.isInteger(line) && (line as number) >= 1 ? { line: line as number } : {}),
          body: bounded(comment.body ?? ""),
        });
      }
    }
    return findings;
  }

  async commentOnPullRequest(repository: string, number: number, body: string, idempotencyKey: string): Promise<void> {
    const parameters = { ...this.repository(repository), issue_number: number };
    const marker = markerFor(idempotencyKey);
    const existing = await this.paginate<GitHubComment>("/repos/{owner}/{repo}/issues/{issue_number}/comments", parameters);
    if (existing.some((comment) => postedWith(comment, marker))) return;
    await this.transport.request({
      method: "POST",
      path: "/repos/{owner}/{repo}/issues/{issue_number}/comments",
      parameters: { ...parameters, body: withMarker(body, marker) },
    });
  }

  async replyToReviewComment(repository: string, number: number, commentId: number, body: string, idempotencyKey: string): Promise<void> {
    const parameters = { ...this.repository(repository), pull_number: number };
    const marker = markerFor(idempotencyKey);
    const existing = await this.paginate<GitHubComment>("/repos/{owner}/{repo}/pulls/{pull_number}/comments", parameters);
    if (existing.some((comment) => postedWith(comment, marker))) return;
    await this.transport.request({
      method: "POST",
      path: "/repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies",
      parameters: { ...parameters, comment_id: commentId, body: withMarker(body, marker) },
    });
  }

  async setPullRequestRunning(repository: string, number: number, running: boolean): Promise<void> {
    const parameters = { ...this.repository(repository), issue_number: number };
    const issue = await this.transport.request<{ labels: Array<string | { name?: string }> }>({
      method: "GET",
      path: "/repos/{owner}/{repo}/issues/{issue_number}",
      parameters,
    });
    const names = issue.labels.map((label) => (typeof label === "string" ? label : label.name)).filter((name): name is string => name !== undefined);
    if (names.includes(RUNNING_LABEL) === running) return;
    const labels = running ? [...names, RUNNING_LABEL] : names.filter((name) => name !== RUNNING_LABEL);
    await this.transport.request({ method: "PATCH", path: "/repos/{owner}/{repo}/issues/{issue_number}", parameters: { ...parameters, labels } });
  }

  /**
   * CHANGES_REQUESTED reviews from OWNER, MEMBER, or COLLABORATOR whose author's latest decisive review (approve,
   * request changes, or dismissal) is still a request for changes. A dismissed review has the DISMISSED state.
   */
  private async requestingReviews(repository: string, number: number): Promise<Array<{ id: number; author: string; body: string }>> {
    const reviews = await this.paginate<GitHubReview>("/repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
      ...this.repository(repository),
      pull_number: number,
    });
    const latest = new Map<string, string>();
    for (const review of reviews) {
      const login = review.user?.login;
      if (login !== undefined && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) latest.set(login, review.state);
    }
    return reviews.flatMap((review) => {
      const login = review.user?.login;
      if (login === undefined || review.state !== "CHANGES_REQUESTED" || !isTrustedAssociation(review.author_association)
        || latest.get(login) !== "CHANGES_REQUESTED" || !Number.isSafeInteger(review.id)) return [];
      return [{ id: review.id, author: login, body: review.body ?? "" }];
    });
  }

  private async reviewComments(repository: string, number: number, reviewId: number): Promise<GitHubReviewComment[]> {
    return this.paginate<GitHubReviewComment>("/repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments", {
      ...this.repository(repository),
      pull_number: number,
      review_id: reviewId,
    });
  }

  private async paginate<T>(path: string, parameters: Record<string, unknown>): Promise<T[]> {
    const entries: T[] = [];
    for (let page = 1; ; page += 1) {
      const current = await this.transport.request<T[]>({ method: "GET", path, parameters: { ...parameters, per_page: 100, page } });
      entries.push(...current);
      if (current.length < 100) return entries;
    }
  }

  private repository(repository: string): { owner: string; repo: string } {
    if (!this.repositories.includes(repository)) throw new Error(`GitHub repository is not configured: ${repository}`);
    return parseRepository(repository);
  }
}

function isTrustedAssociation(association: string | undefined): boolean {
  return association === "OWNER" || association === "MEMBER" || association === "COLLABORATOR";
}

/**
 * The body as posted: any HTML comment opener in the text (model rationale, review quotes) is broken up, so the only
 * marker in a posted comment is the one appended here, on its last line.
 */
function withMarker(body: string, marker: string): string {
  return `${body.replace(/<!--/g, "<! --")}\n\n${AGENT_MARKER} ${marker}`;
}

/** A comment counts as posted for a key only when it ends with that key's marker line, as withMarker writes it. */
function postedWith(comment: GitHubComment, marker: string): boolean {
  return comment.body?.trimEnd().endsWith(`${AGENT_MARKER} ${marker}`) === true;
}

function markerFor(idempotencyKey: string): string {
  if (idempotencyKey.length === 0) throw new Error("Comment idempotency key is required");
  return `<!-- aidd-autopilot:${encodeURIComponent(idempotencyKey)} -->`;
}

/** Bounds a GitHub body to what a request may carry, by code point like the contract's maxLength. */
function bounded(body: string): string {
  const characters = Array.from(body);
  return characters.length <= MAX_FOLLOW_UP_FINDING_BODY ? body : characters.slice(0, MAX_FOLLOW_UP_FINDING_BODY).join("");
}
