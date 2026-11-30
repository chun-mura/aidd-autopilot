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

  /**
   * Every run of `head_sha` on `branch` in this repository, any event and status. Entries for another sha, branch, or
   * head repository (a fork's branch of the same name) are dropped.
   */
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
      const headRepository = isRecord(run.head_repository) ? run.head_repository.full_name : undefined;
      if (typeof headRepository !== "string" || headRepository.toLowerCase() !== input.repository.toLowerCase()) continue;
      if (typeof run.status !== "string" || typeof run.created_at !== "string") continue;
      result.push({
        id: run.id as number,
        name: run.name,
        ...(Number.isSafeInteger(run.workflow_id) ? { workflow_id: run.workflow_id as number } : {}),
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
   * The last JOB_LOG_TAIL_BYTES of a job's log, or undefined when the true end cannot be read. The API answers with
   * one redirect to the log's storage; only an https target is followed, once, without the GitHub token. The
   * storage may ignore a suffix range (`bytes=-n`) and send the whole log, so a long log is asked for again with an
   * explicit start (`bytes=<size-n>-`). A body that is cut off at JOB_LOG_MAX_BYTES is never returned as the end.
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
      await discard(first);
      if (first.status < 300 || first.status >= 400 || location === null) return undefined;
      const target = new URL(location, api);
      if (target.protocol !== "https:") return undefined;
      const get = (range: string) => this.fetchLog(target, { method: "GET", redirect: "error", signal, headers: { range } });

      let log = await get(`bytes=-${JOB_LOG_RANGE_BYTES}`);
      if (log.status === 200) {
        const length = contentLength(log);
        if (length !== undefined && length > JOB_LOG_RANGE_BYTES) {
          // The suffix range was ignored: ask for the end by its start offset.
          await discard(log);
          log = await get(`bytes=${length - JOB_LOG_RANGE_BYTES}-`);
          if (log.status !== 206 || !reachesEnd(log, length)) {
            await discard(log);
            return undefined;
          }
        }
      } else if (log.status !== 206 || !reachesEnd(log)) {
        await discard(log);
        return undefined;
      }
      const read = await readTail(log, JOB_LOG_MAX_BYTES, JOB_LOG_TAIL_BYTES);
      if (!read.complete) return undefined;
      return new TextDecoder("utf-8", { fatal: false }).decode(read.tail).replace(/^\uFFFD+/, "");
    } catch {
      return undefined;
    }
  }
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function contentLength(response: Response): number | undefined {
  const value = response.headers.get("content-length");
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : undefined;
}

/**
 * A partial response that ends at the last byte of the log (`Content-Range: bytes a-b/total` with b = total - 1),
 * and, when the total is known from an earlier answer, of that same log. Without a Content-Range it is not trusted.
 */
function reachesEnd(response: Response, expectedTotal?: number): boolean {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  if (match === null) return false;
  const end = Number(match[2]);
  const total = Number(match[3]);
  return end + 1 === total && (expectedTotal === undefined || total === expectedTotal);
}

/**
 * Reads a response body up to `maxBytes` in total and returns its last `tailBytes`. `complete` is false when the
 * body was longer and was cut off, so what was read is not the end of the log.
 */
async function readTail(response: Response, maxBytes: number, tailBytes: number): Promise<{ tail: Uint8Array; complete: boolean }> {
  const reader = response.body?.getReader();
  if (reader === undefined) return { tail: new Uint8Array(), complete: true };
  let read = 0;
  let tail = new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) return { tail, complete: true };
    if (read + value.length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { tail, complete: false };
    }
    read += value.length;
    const joined = new Uint8Array(tail.length + value.length);
    joined.set(tail);
    joined.set(value, tail.length);
    tail = joined.length > tailBytes ? joined.slice(joined.length - tailBytes) : joined;
  }
}
