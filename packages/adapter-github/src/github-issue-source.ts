import {
  isRiskLabel,
  KNOWLEDGE_LABEL,
  type AutomationIssueSink,
  type PendingAutomationIssue,
  type PullRequestPolicySource,
  type IssueContext,
  type IssueSource,
  type KnowledgePullRequestSource,
  type PullRequestInput,
  type PullRequestLabeler,
  type RiskLabel,
  type TaskRef,
} from "@aidd-autopilot/core";
import {
  OctokitGitHubTransport,
  type GitHubRequest,
  type GitHubTokenProvider,
  type GitHubTransport,
} from "./github-client.js";
import { isRecord, parseRepository } from "./repository.js";

export { GitHubRepositoryConfigSource, REPOSITORY_CONFIG_MAX_BYTES } from "./github-repository-config-source.js";
export { GitHubWorkflowRuns } from "./github-workflow-runs.js";
export { GitHubPullRequestSource, type GitHubPullRequestSourceOptions } from "./github-pull-request-source.js";

const AGENT_MARKER = "<!-- aidd-autopilot -->";
const QUESTION_MARKER = "<!-- aidd-autopilot:question -->";

interface GitHubIssue {
  number: number;
  title: string;
  created_at?: string;
  body: string | null;
  labels: Array<string | { name?: string }>;
  pull_request?: unknown;
  user?: { login?: string; type?: string } | null;
}

const AUTOMATION_LABEL = "aidd:automation";
/** `<!-- aidd-automation:<repository>:<automation id>:<fire id> -->`, the last line of every automation Issue. */
const AUTOMATION_MARKER = /<!-- aidd-automation:([^:\s/]+\/[^:\s/]+):([a-z0-9][a-z0-9-]{0,39}):(fire-[A-Za-z0-9-]{1,64}) -->/;

function automationMarker(repository: string, automationId: string, fireId: string): string {
  return `<!-- aidd-automation:${repository}:${automationId}:${fireId} -->`;
}

interface GitHubComment {
  user: { login?: string } | null;
  body: string | null;
  author_association?: string;
}

interface GitHubPullRequest {
  html_url: string;
  number: number;
  body: string | null;
}

export interface GitHubIssueSourceOptions {
  repositories: readonly string[];
  transport?: GitHubTransport;
  token?: GitHubTokenProvider;
  /**
   * The login of this controller's App bot. An Issue counts as an automation Issue only when this bot authored
   * it and it carries the automation marker: anyone can write the marker. Absent: no Issue is an automation Issue.
   */
  automationAuthor?: () => Promise<string>;
}

export interface GitHubBranchProtectionOptions {
  transport?: GitHubTransport;
  token?: GitHubTokenProvider;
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

/** Created once per repository when missing. The description says what the label is not. */
const RISK_LABEL_DEFINITIONS: Record<RiskLabel, { color: string; description: string }> = {
  "aidd:risk-low": { color: "0e8a16", description: "aidd-autopilot: low review risk (routing only, not an approval)" },
  "aidd:risk-high": { color: "b60205", description: "aidd-autopilot: high review risk (routing only, not an approval)" },
};

interface GitHubLabel {
  name: string;
}

export class GitHubIssueSource implements IssueSource, PullRequestLabeler, KnowledgePullRequestSource, AutomationIssueSink {
  private readonly repositories: readonly string[];
  private readonly transport: GitHubTransport;
  private readonly automationAuthor: (() => Promise<string>) | undefined;

  constructor(options: GitHubIssueSourceOptions) {
    if (options.repositories.length === 0) throw new Error("At least one GitHub repository is required");
    options.repositories.forEach(parseRepository);
    this.repositories = [...new Set(options.repositories)];
    this.automationAuthor = options.automationAuthor;
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  /**
   * The automation an Issue belongs to: its marker names this repository, and this controller's App bot wrote
   * it. Undefined for every other Issue, including one whose marker a person copied.
   */
  private async automationOrigin(repository: string, issue: GitHubIssue): Promise<NonNullable<TaskRef["origin"]> | undefined> {
    const match = AUTOMATION_MARKER.exec(issue.body ?? "");
    if (match === null || this.automationAuthor === undefined) return undefined;
    if (match[1]!.toLowerCase() !== repository.toLowerCase()) return undefined;
    if (issue.user?.type !== "Bot" || issue.user.login !== await this.automationAuthor()) return undefined;
    return { kind: "automation", automation_id: match[2]!, fire_id: match[3]! };
  }

  async listPendingAutomationIssues(repository: string): Promise<PendingAutomationIssue[]> {
    const { owner, repo } = this.taskRepository({ provider: "github", repository, issue_number: 1 });
    const pending: PendingAutomationIssue[] = [];
    for (let page = 1; ; page += 1) {
      const issues = await this.transport.request<GitHubIssue[]>({
        method: "GET",
        path: "/repos/{owner}/{repo}/issues",
        parameters: { owner, repo, labels: AUTOMATION_LABEL, state: "open", per_page: 100, page },
      });
      for (const issue of issues) {
        if (issue.pull_request !== undefined) continue;
        const names = issue.labels.map(labelName);
        // An Issue that reached a pull request waits for a human review; it does not hold back the next fire.
        if (names.includes("aidd:done") || names.includes("aidd:split-proposed")) continue;
        const origin = await this.automationOrigin(repository, issue);
        if (origin !== undefined) pending.push({ issue_number: issue.number, automation_id: origin.automation_id, fire_id: origin.fire_id });
      }
      if (issues.length < 100) return pending;
    }
  }

  async createAutomationIssue(input: {
    repository: string;
    automation_id: string;
    fire_id: string;
    title: string;
    body: string;
    created_after: string;
  }): Promise<number> {
    const { owner, repo } = this.taskRepository({ provider: "github", repository: input.repository, issue_number: 1 });
    const marker = automationMarker(input.repository, input.automation_id, input.fire_id);
    // A previous attempt of this fire may have opened the Issue before its record was saved.
    for (let page = 1; ; page += 1) {
      const issues = await this.transport.request<GitHubIssue[]>({
        method: "GET",
        path: "/repos/{owner}/{repo}/issues",
        parameters: { owner, repo, labels: AUTOMATION_LABEL, state: "all", since: input.created_after, per_page: 100, page },
      });
      for (const issue of issues.filter((candidate) => candidate.pull_request === undefined && candidate.body?.includes(marker) === true)) {
        if (await this.automationOrigin(input.repository, issue) !== undefined) return issue.number;
      }
      if (issues.length < 100) break;
    }
    const created = await this.transport.request<GitHubIssue>({
      method: "POST",
      path: "/repos/{owner}/{repo}/issues",
      parameters: { owner, repo, title: input.title, body: `${input.body}\n\n${marker}`, labels: ["aidd:run", AUTOMATION_LABEL] },
    });
    return created.number;
  }

  async listQueued(): Promise<TaskRef[]> {
    return (await this.listByLabel("aidd:run")).tasks;
  }

  async listSizeConflicts(): Promise<TaskRef[]> {
    return (await this.listByLabel("aidd:run")).conflicts;
  }

  async listResumable(): Promise<TaskRef[]> {
    const resumable: TaskRef[] = [];
    for (const task of (await this.listByLabel("aidd:needs-info")).tasks) {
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

  /**
   * Read-only. Issues with more than one size label are returned as conflicts, not as tasks, so one
   * bad Issue never stops the listing for the others and nothing is written to GitHub here. Tasks come
   * oldest first across every repository, which is the order dispatch fills its slots in.
   */
  private async listByLabel(label: "aidd:run" | "aidd:needs-info"): Promise<{ tasks: TaskRef[]; conflicts: TaskRef[] }> {
    const tasks: Array<{ task: TaskRef; created_at: string }> = [];
    const conflicts: TaskRef[] = [];
    for (const repository of this.repositories) {
      const { owner, repo } = parseRepository(repository);
      for (let page = 1; ; page += 1) {
        const issues = await this.transport.request<GitHubIssue[]>({
          method: "GET",
          path: "/repos/{owner}/{repo}/issues",
          parameters: { owner, repo, labels: label, state: "open", sort: "created", direction: "asc", per_page: 100, page },
        });
        for (const issue of issues) {
          if (issue.pull_request !== undefined) continue;
          // A split proposal is terminal until a human removes the label; picking it up again would open a
          // second design-document pull request (aidd:size-L is still on the Issue).
          if (issue.labels.some((issueLabel) => labelName(issueLabel) === "aidd:split-proposed")) continue;
          const task: TaskRef = { provider: "github", repository, issue_number: issue.number, display_name: issue.title };
          const sizes = sizeLabels(issue.labels);
          if (sizes.length > 1) {
            conflicts.push(task);
            continue;
          }
          const size = sizes[0];
          const origin = await this.automationOrigin(repository, issue);
          tasks.push({
            task: { ...task, ...(size === undefined ? {} : { size }), ...(origin === undefined ? {} : { origin }) },
            created_at: issue.created_at ?? "",
          });
        }
        if (issues.length < 100) break;
      }
    }
    // A stable sort on GitHub's ISO 8601 UTC timestamps keeps each repository's own order on ties.
    tasks.sort((first, second) => first.created_at.localeCompare(second.created_at));
    return { tasks: tasks.map((entry) => entry.task), conflicts };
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
    return (await this.findOrCreatePullRequest(task, input)).html_url;
  }

  async countOpenKnowledgePullRequests(repository: string): Promise<number> {
    if (!this.repositories.includes(repository)) throw new Error(`GitHub repository is not configured: ${repository}`);
    const { owner, repo } = parseRepository(repository);
    let count = 0;
    for (let page = 1; ; page += 1) {
      const issues = await this.transport.request<GitHubIssue[]>({
        method: "GET",
        path: "/repos/{owner}/{repo}/issues",
        parameters: { owner, repo, labels: KNOWLEDGE_LABEL, state: "open", per_page: 100, page },
      });
      count += issues.filter((issue) => issue.pull_request !== undefined).length;
      if (issues.length < 100) return count;
    }
  }

  /** Opens (or finds) the pull request, then labels it. Adding a label it already has changes nothing. */
  async publishKnowledgePullRequest(task: TaskRef, input: PullRequestInput): Promise<string> {
    const pullRequest = await this.findOrCreatePullRequest(task, input);
    const { owner, repo } = this.taskRepository(task);
    await this.transport.request<unknown>({
      method: "POST",
      path: "/repos/{owner}/{repo}/issues/{issue_number}/labels",
      parameters: { owner, repo, issue_number: pullRequest.number, labels: [KNOWLEDGE_LABEL] },
    });
    return pullRequest.html_url;
  }

  async commentOnPullRequest(task: TaskRef, pullRequestUrl: string, body: string, idempotencyKey: string): Promise<void> {
    const { owner, repo } = this.taskRepository(task);
    const match = new RegExp(`^https://github\\.com/${escapeRegExp(owner)}/${escapeRegExp(repo)}/pull/([1-9][0-9]*)$`).exec(pullRequestUrl);
    if (match === null) throw new Error("Pull request URL does not belong to the task's repository");
    if (idempotencyKey.length === 0) throw new Error("Comment idempotency key is required");
    const marker = `<!-- aidd-autopilot:run:${encodeURIComponent(idempotencyKey)} -->`;
    const issue = { ...task, issue_number: Number(match[1]) };
    if ((await this.listComments(issue)).some((comment) => comment.body?.includes(marker) === true)) return;
    await this.postComment(issue, `${body}\n\n${AGENT_MARKER} ${marker}`);
  }

  private async findOrCreatePullRequest(task: TaskRef, input: PullRequestInput): Promise<GitHubPullRequest> {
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
      if (matching !== undefined) return matching;
      if (existing.length < 100) break;
    }

    const created = await this.transport.request<GitHubPullRequest>({
      method: "POST",
      path: "/repos/{owner}/{repo}/pulls",
      parameters: {
        owner,
        repo,
        head: input.branch,
        base: input.base,
        title: input.title,
        body: `${input.body}\n\n${marker}`,
      },
    });
    return created;
  }

  /**
   * Adds one review risk label to a pull request of the task's repository. Only RISK_LABELS are accepted. The label is
   * created when the repository lacks it (a concurrent creation is accepted when the label is there afterwards), and
   * adding a label the pull request already has changes nothing, so a retry is harmless. Needs Issues write only.
   */
  async applyRiskLabel(task: TaskRef, pullRequestUrl: string, label: RiskLabel): Promise<void> {
    if (!isRiskLabel(label)) throw new Error(`Refusing to apply a label outside the review risk allowlist: ${String(label)}`);
    const { owner, repo } = this.taskRepository(task);
    const issueNumber = pullRequestNumber(pullRequestUrl, owner, repo);
    if (!await this.hasLabel(owner, repo, label)) {
      try {
        await this.transport.request<GitHubLabel>({
          method: "POST",
          path: "/repos/{owner}/{repo}/labels",
          parameters: { owner, repo, name: label, ...RISK_LABEL_DEFINITIONS[label] },
        });
      } catch (error: unknown) {
        if (!await this.hasLabel(owner, repo, label)) throw error;
      }
    }
    await this.transport.request<GitHubLabel[]>({
      method: "POST",
      path: "/repos/{owner}/{repo}/issues/{issue_number}/labels",
      parameters: { owner, repo, issue_number: issueNumber, labels: [label] },
    });
  }

  private async hasLabel(owner: string, repo: string, label: string): Promise<boolean> {
    for (let page = 1; ; page += 1) {
      const labels = await this.transport.request<GitHubLabel[]>({
        method: "GET",
        path: "/repos/{owner}/{repo}/labels",
        parameters: { owner, repo, per_page: 100, page },
      });
      if (labels.some((existing) => existing.name.toLowerCase() === label.toLowerCase())) return true;
      if (labels.length < 100) return false;
    }
  }

  async markDone(task: TaskRef, pullRequestUrl: string, idempotencyKey: string): Promise<void> {
    const marker = stateMarker(idempotencyKey, "done");
    await this.postStateComment(task, `Pull request: ${pullRequestUrl}\n\n${AGENT_MARKER} ${marker}`, marker);
    await this.replaceStateLabel(task, "aidd:done");
  }

  async markSplitProposed(task: TaskRef, comment: string, idempotencyKey: string): Promise<void> {
    const marker = stateMarker(idempotencyKey, "split-proposed");
    await this.postStateComment(task, `${comment}\n\n${AGENT_MARKER} ${marker}`, marker);
    await this.replaceStateLabel(task, "aidd:split-proposed");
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

/** The number of a pull request URL in the given repository. Any other URL is refused, so no other Issue is labeled. */
function pullRequestNumber(url: string, owner: string, repo: string): number {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]{0,9})$/.exec(url);
  if (match === null || match[1]!.toLowerCase() !== owner.toLowerCase() || match[2]!.toLowerCase() !== repo.toLowerCase()) {
    throw new Error(`Not a pull request of ${owner}/${repo}: ${url}`);
  }
  return Number(match[3]);
}

function labelName(label: string | { name?: string }): string | undefined {
  return typeof label === "string" ? label : label.name;
}

/** Size labels and the automation label are not states: a state change keeps them. */
function isAiddStateLabel(label: string): boolean {
  return label.startsWith("aidd:") && !label.startsWith("aidd:size-") && label !== AUTOMATION_LABEL;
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

function stateMarker(idempotencyKey: string, state: "needs-info" | "blocked" | "done" | "split-proposed"): string {
  if (idempotencyKey.length === 0) throw new Error("State update idempotency key is required");
  return `<!-- aidd-autopilot:run:${encodeURIComponent(idempotencyKey)}:${state} -->`;
}

export type { GitHubRequest, GitHubTransport } from "./github-client.js";
export { OctokitGitHubTransport, type GitHubTokenProvider } from "./github-client.js";
export {
  CONTROLLER_PERMISSIONS,
  GitHubApp,
  RUNNER_PERMISSIONS,
  type GitHubAppOptions,
  type GitHubPermissions,
  type InstallationCredential,
} from "./github-app.js";
