import type { CiRun, CiSource, FailedCiJob, WorkflowRunSource, WorkflowRunSummary } from "@aidd-autopilot/core";
import { OctokitGitHubTransport, type GitHubTokenProvider, type GitHubTransport } from "./github-client.js";
import { isRecord, parseRepository } from "./repository.js";

export interface GitHubWorkflowRunsOptions {
  transport?: GitHubTransport;
  token?: GitHubTokenProvider;
  /** For job logs, which are read outside the JSON API. Tests inject it. Defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
}

/** A job log is read for at most this long, and at most this many bytes, of which only the end is kept. */
export const JOB_LOG_TIMEOUT_MS = 30_000;
export const JOB_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Asked for with a Range header; a server that ignores it is cut off at JOB_LOG_MAX_BYTES. */
export const JOB_LOG_RANGE_BYTES = 1024 * 1024;
/** Bytes of the log's end that are returned. */
export const JOB_LOG_TAIL_BYTES = 8 * 1024;

/**
 * Reads completed GitHub Actions runs with the controller's actions:read permission. Only well-formed entries
 * are returned; names are untrusted text that the caller bounds and escapes.
 */
export class GitHubWorkflowRuns implements WorkflowRunSource, CiSource {
  private readonly transport: GitHubTransport;
  private readonly token: GitHubTokenProvider | undefined;
  private readonly fetchLog: typeof globalThis.fetch;

  constructor(options: GitHubWorkflowRunsOptions) {
    this.token = options.token;
    this.fetchLog = options.fetch ?? globalThis.fetch;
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

  /** Every run of `head_sha` on `branch`, any event and status. Entries for another sha or branch are dropped. */
  async listHeadRuns(input: { repository: string; branch: string; head_sha: string }): Promise<CiRun[]> {
    const { owner, repo } = parseRepository(input.repository);
    const response = await this.transport.request<unknown>({
      method: "GET",
      path: "/repos/{owner}/{repo}/actions/runs",
      parameters: { owner, repo, head_sha: input.head_sha, per_page: 100 },
    });
    const runs = isRecord(response) && Array.isArray(response.workflow_runs) ? response.workflow_runs : [];
    const result: CiRun[] = [];
    for (const run of runs) {
      if (!isRecord(run) || !Number.isSafeInteger(run.id) || (run.id as number) < 1 || typeof run.name !== "string") continue;
      if (run.head_sha !== input.head_sha || run.head_branch !== input.branch) continue;
      if (typeof run.status !== "string" || typeof run.created_at !== "string") continue;
      result.push({
        id: run.id as number,
        name: run.name,
        head_sha: input.head_sha,
        head_branch: input.branch,
        status: run.status,
        conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
        created_at: run.created_at,
      });
    }
    return result;
  }

  async listFailedJobs(input: { repository: string; run_id: number }): Promise<FailedCiJob[]> {
    const { owner, repo } = parseRepository(input.repository);
    const response = await this.transport.request<unknown>({
      method: "GET",
      path: "/repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
      parameters: { owner, repo, run_id: input.run_id, filter: "latest", per_page: 100 },
    });
    const jobs = isRecord(response) && Array.isArray(response.jobs) ? response.jobs : [];
    const failed: FailedCiJob[] = [];
    for (const job of jobs) {
      if (!isRecord(job) || !Number.isSafeInteger(job.id) || (job.id as number) < 1 || typeof job.name !== "string") continue;
      if (job.conclusion !== "failure" && job.conclusion !== "timed_out") continue;
      failed.push({
        job_id: job.id as number,
        workflow: typeof job.workflow_name === "string" ? job.workflow_name : "",
        job: job.name,
        conclusion: job.conclusion,
      });
    }
    return failed;
  }

  /**
   * The last JOB_LOG_TAIL_BYTES of a job's log, or undefined when it cannot be read. The API answers with one
   * redirect to the log's storage; only an https target is followed, once, without the GitHub token. The download
   * stops at JOB_LOG_MAX_BYTES or JOB_LOG_TIMEOUT_MS.
   */
  async readJobLogTail(input: { repository: string; job_id: number }): Promise<string | undefined> {
    if (this.token === undefined) return undefined;
    const { owner, repo } = parseRepository(input.repository);
    const signal = AbortSignal.timeout(JOB_LOG_TIMEOUT_MS);
    try {
      const token = await this.token(owner);
      const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${input.job_id}/logs`;
      const first = await this.fetchLog(api, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { authorization: `token ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      });
      const location = first.headers.get("location");
      await first.body?.cancel().catch(() => undefined);
      if (first.status < 300 || first.status >= 400 || location === null) return undefined;
      const target = new URL(location, api);
      if (target.protocol !== "https:") return undefined;
      const log = await this.fetchLog(target, { method: "GET", redirect: "error", signal, headers: { range: `bytes=-${JOB_LOG_RANGE_BYTES}` } });
      if (log.status !== 200 && log.status !== 206) {
        await log.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const bytes = await readTail(log, JOB_LOG_MAX_BYTES, JOB_LOG_TAIL_BYTES);
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFFFD+/, "");
    } catch {
      return undefined;
    }
  }
}

/** Reads a response body up to `maxBytes` in total and returns its last `tailBytes`. Longer bodies are cut off. */
async function readTail(response: Response, maxBytes: number, tailBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  let read = 0;
  let tail = new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) break;
    const chunk = read + value.length > maxBytes ? value.subarray(0, maxBytes - read) : value;
    read += chunk.length;
    const joined = new Uint8Array(tail.length + chunk.length);
    joined.set(tail);
    joined.set(chunk, tail.length);
    tail = joined.length > tailBytes ? joined.slice(joined.length - tailBytes) : joined;
    if (read >= maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return tail;
}
