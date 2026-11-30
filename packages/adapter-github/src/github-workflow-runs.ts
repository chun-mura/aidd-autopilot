import type { WorkflowRunSource, WorkflowRunSummary } from "@aidd-autopilot/core";
import { OctokitGitHubTransport, type GitHubTokenProvider, type GitHubTransport } from "./github-client.js";
import { isRecord, parseRepository } from "./repository.js";

export interface GitHubWorkflowRunsOptions {
  transport?: GitHubTransport;
  token?: GitHubTokenProvider;
}

/**
 * Reads completed GitHub Actions runs with the controller's actions:read permission. Only well-formed entries
 * are returned; names are untrusted text that the caller bounds and escapes.
 */
export class GitHubWorkflowRuns implements WorkflowRunSource {
  private readonly transport: GitHubTransport;

  constructor(options: GitHubWorkflowRunsOptions) {
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  /** The most recent page of completed push runs on `branch`. Older runs were handled by earlier ticks. */
  async listCompletedRuns(input: { repository: string; branch: string }): Promise<WorkflowRunSummary[]> {
    const { owner, repo } = parseRepository(input.repository);
    const response = await this.transport.request<unknown>({
      method: "GET",
      path: "/repos/{owner}/{repo}/actions/runs",
      parameters: { owner, repo, branch: input.branch, event: "push", status: "completed", per_page: 100 },
    });
    const runs = isRecord(response) && Array.isArray(response.workflow_runs) ? response.workflow_runs : [];
    const summaries: WorkflowRunSummary[] = [];
    for (const run of runs) {
      if (!isRecord(run) || !Number.isSafeInteger(run.id) || (run.id as number) < 1 || typeof run.name !== "string") continue;
      // The filters are asked for; the response is checked too, so another branch's or event's run never fires.
      if (run.head_branch !== input.branch || run.event !== "push" || run.status !== "completed") continue;
      summaries.push({
        id: run.id as number,
        name: run.name,
        conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
        head_sha: typeof run.head_sha === "string" ? run.head_sha : "",
      });
    }
    return summaries;
  }

  async listFailedJobNames(input: { repository: string; run_id: number }): Promise<string[]> {
    const { owner, repo } = parseRepository(input.repository);
    const response = await this.transport.request<unknown>({
      method: "GET",
      path: "/repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
      parameters: { owner, repo, run_id: input.run_id, filter: "latest", per_page: 100 },
    });
    const jobs = isRecord(response) && Array.isArray(response.jobs) ? response.jobs : [];
    return jobs
      .filter((job): job is Record<string, unknown> => isRecord(job) && (job.conclusion === "failure" || job.conclusion === "timed_out") && typeof job.name === "string")
      .map((job) => job.name as string);
  }
}
