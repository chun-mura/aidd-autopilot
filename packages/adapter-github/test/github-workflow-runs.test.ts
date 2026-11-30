import { describe, expect, it } from "vitest";
import { GitHubWorkflowRuns, type GitHubRequest, type GitHubTransport } from "../src/github-issue-source.js";
import { JOB_LOG_MAX_BYTES, JOB_LOG_RANGE_BYTES, JOB_LOG_TAIL_BYTES } from "../src/github-workflow-runs.js";

// The GitHub Actions reads behind CI follow-ups: the runs of one head, the failed jobs of a run, and the bounded end of
// a job's log, fetched through GitHub's one redirect.

const SHA = "a".repeat(40);
const BRANCH = "aidd/acme-widgets-7-run-1";

function transportReturning(body: unknown, requests: GitHubRequest[] = []): GitHubTransport {
  return {
    request: async <T>(request: GitHubRequest): Promise<T> => {
      requests.push(request);
      return structuredClone(body) as T;
    },
  };
}

describe("GitHubWorkflowRuns CI reads", () => {
  it("lists every run of the head on the branch in this repository, any event, keeping only well-formed ones", async () => {
    const requests: GitHubRequest[] = [];
    const run = {
      id: 9, name: "ci", workflow_id: 501, head_sha: SHA, head_branch: BRANCH, head_repository: { full_name: "Acme/Widgets" },
      event: "pull_request", status: "completed", conclusion: "failure", created_at: "2026-11-30T00:00:00Z",
    };
    const transport = transportReturning({
      workflow_runs: [
        run,
        { ...run, id: 10, event: "push", status: "in_progress", conclusion: null },
        { ...run, id: 11, head_branch: "main" },
        { ...run, id: 12, head_sha: "b".repeat(40) },
        { ...run, id: "13" },
        { ...run, id: 14, created_at: undefined },
        // A fork's branch of the same name and sha is not this pull request's CI.
        { ...run, id: 15, head_repository: { full_name: "fork/widgets" } },
        { ...run, id: 16, head_repository: null },
      ],
    }, requests);

    const runs = await new GitHubWorkflowRuns({ transport }).listHeadRuns({ repository: "acme/widgets", branch: BRANCH, head_sha: SHA });

    expect(runs).toEqual([
      { id: 9, name: "ci", workflow_id: 501, head_sha: SHA, head_branch: BRANCH, status: "completed", conclusion: "failure", created_at: "2026-11-30T00:00:00Z" },
      { id: 10, name: "ci", workflow_id: 501, head_sha: SHA, head_branch: BRANCH, status: "in_progress", conclusion: null, created_at: "2026-11-30T00:00:00Z" },
    ]);
    expect(requests[0]).toMatchObject({ path: "/repos/{owner}/{repo}/actions/runs", parameters: { owner: "acme", repo: "widgets", head_sha: SHA } });
  });

  it("lists the latest attempt's failed and timed-out jobs with their workflow name", async () => {
    const requests: GitHubRequest[] = [];
    const transport = transportReturning({
      jobs: [
        { id: 1, name: "test", workflow_name: "ci", conclusion: "failure" },
        { id: 2, name: "lint", workflow_name: "ci", conclusion: "success" },
        { id: 3, name: "e2e", conclusion: "timed_out" },
        { id: 4, name: "skipped", conclusion: "cancelled" },
      ],
    }, requests);

    expect(await new GitHubWorkflowRuns({ transport }).listFailedJobs({ repository: "acme/widgets", run_id: 9 })).toEqual([
      { job_id: 1, workflow: "ci", job: "test", conclusion: "failure" },
      { job_id: 3, workflow: "", job: "e2e", conclusion: "timed_out" },
    ]);
    expect(requests[0]).toMatchObject({ parameters: { run_id: 9, filter: "latest" } });
  });
});

describe("GitHubWorkflowRuns job log tail", () => {
  type Call = { url: string; init: RequestInit | undefined };

  function logFetch(responses: Array<() => Response>, calls: Call[]): typeof globalThis.fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (next === undefined) throw new Error("unexpected fetch");
      return next();
    }) as typeof globalThis.fetch;
  }

  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  const adapter = (fetch: typeof globalThis.fetch) =>
    new GitHubWorkflowRuns({ transport: transportReturning({}), token: async () => "installation-token", fetch });

  const partial = (body: string, start: number, total: number) => () => new Response(body, {
    status: 206, headers: { "content-range": `bytes ${start}-${start + Buffer.byteLength(body) - 1}/${total}` },
  });

  it("follows the one https redirect without the token and returns the end of the log", async () => {
    const calls: Call[] = [];
    const log = `${"x".repeat(20_000)}\nerror: expected 1`;
    const tail = await adapter(logFetch([redirect("https://logs.example.test/job/77"), partial(log, 3_000_000, 3_000_000 + Buffer.byteLength(log))], calls))
      .readJobLogTail({ repository: "acme/widgets", job_id: 77 });

    expect(tail?.endsWith("error: expected 1")).toBe(true);
    expect(Buffer.byteLength(tail!)).toBeLessThanOrEqual(JOB_LOG_TAIL_BYTES);
    expect(calls[0]).toMatchObject({ url: "https://api.github.com/repos/acme/widgets/actions/jobs/77/logs", init: { redirect: "manual" } });
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe("token installation-token");
    expect(calls[1]).toMatchObject({ url: "https://logs.example.test/job/77", init: { redirect: "error" } });
    expect(JSON.stringify(calls[1]!.init!.headers)).not.toContain("installation-token");
    expect((calls[1]!.init!.headers as Record<string, string>).range).toBe(`bytes=-${JOB_LOG_RANGE_BYTES}`);
  });

  it("asks again by start offset when the storage ignores the suffix range of a long log", async () => {
    const calls: Call[] = [];
    const total = 12 * 1024 * 1024;
    const end = "the real end of the log";
    const tail = await adapter(logFetch([
      redirect("https://logs.example.test/job/77"),
      // The suffix range is ignored: the whole log is offered.
      () => new Response("x".repeat(1024), { status: 200, headers: { "content-length": String(total) } }),
      partial(`${"y".repeat(JOB_LOG_RANGE_BYTES - end.length)}${end}`, total - JOB_LOG_RANGE_BYTES, total),
    ], calls)).readJobLogTail({ repository: "acme/widgets", job_id: 77 });

    expect(tail?.endsWith(end)).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({ url: "https://logs.example.test/job/77", init: { redirect: "error" } });
    expect((calls[2]!.init!.headers as Record<string, string>).range).toBe(`bytes=${total - JOB_LOG_RANGE_BYTES}-`);
    expect(JSON.stringify(calls[2]!.init!.headers)).not.toContain("installation-token");
  });

  it("returns undefined rather than a middle part when the end of a long log cannot be had", async () => {
    const total = 12 * 1024 * 1024;
    const whole = () => new Response("x".repeat(1024), { status: 200, headers: { "content-length": String(total) } });
    const read = (responses: Array<() => Response>) => adapter(logFetch([redirect("https://logs.example.test/job/77"), ...responses], []))
      .readJobLogTail({ repository: "acme/widgets", job_id: 77 });

    // The explicit range is ignored too, ends short of the log, or belongs to another size.
    expect(await read([whole, whole])).toBeUndefined();
    expect(await read([whole, partial("y".repeat(100), total - JOB_LOG_RANGE_BYTES, total + 500)])).toBeUndefined();
    expect(await read([() => new Response("z", { status: 206 })])).toBeUndefined();
    // No length is given and the body runs past the limit: what was read is not the end.
    let served = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        served += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
      },
    });
    expect(await read([() => new Response(endless, { status: 200 })])).toBeUndefined();
    expect(served).toBeLessThanOrEqual(JOB_LOG_MAX_BYTES + 2 * 64 * 1024);
  });

  it("takes a short log whole when the storage sends it all", async () => {
    const tail = await adapter(logFetch([redirect("https://logs.example.test/job/77"), () => new Response("short log\nFAIL", { status: 200 })], []))
      .readJobLogTail({ repository: "acme/widgets", job_id: 77 });
    expect(tail).toBe("short log\nFAIL");
  });

  it("refuses a redirect to a non-https target, and an answer that is not a redirect", async () => {
    const calls: Call[] = [];
    expect(await adapter(logFetch([redirect("http://logs.example.test/job/77")], calls)).readJobLogTail({ repository: "acme/widgets", job_id: 77 }))
      .toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(await adapter(logFetch([() => new Response("log", { status: 200 })], [])).readJobLogTail({ repository: "acme/widgets", job_id: 77 }))
      .toBeUndefined();
  });

  it("returns undefined, never throws, when the log cannot be read", async () => {
    const failing = (async () => { throw new Error("network down"); }) as typeof globalThis.fetch;
    expect(await adapter(failing).readJobLogTail({ repository: "acme/widgets", job_id: 77 })).toBeUndefined();
    expect(await new GitHubWorkflowRuns({ transport: transportReturning({}) }).readJobLogTail({ repository: "acme/widgets", job_id: 77 })).toBeUndefined();
  });
});
