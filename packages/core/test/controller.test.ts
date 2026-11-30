import { createHash } from "node:crypto";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  FakeRunnerLauncher,
  needsInfoResult,
  retryableModelFailure,
  succeededResult,
  type FakeRunnerOptions,
} from "../../../fixtures/workflows/fake-runner.js";
import {
  BLOCK_REASONS,
  Controller,
  type IssueContext,
  type NotificationEvent,
  type Notifier,
  type IssueSource,
  type ModelDataPolicy,
  type PullRequestInput,
  type RepositoryConfigResolution,
  type RunArtifacts,
  type RunRecord,
  type RunStore,
  type SplitMessages,
  type TaskRef,
} from "../src/index.js";

/** One in-process tick: dispatch at most one run, then run it the way its worker would. */
async function tick(controller: Controller, records: readonly RunRecord[] = []): Promise<void> {
  for (const runId of await controller.dispatch({ records, owned: new Set(), maxConcurrentRuns: 1 })) await controller.advance(runId);
}

const task: TaskRef = { provider: "github", repository: "o/r", issue_number: 7 };
const issueContext: IssueContext = { title: "Implement x", body: "Details", comments: [] };

class MemoryRunStore implements RunStore {
  readonly records = new Map<string, RunRecord>();
  readonly failOnSaveCalls = new Set<number>();
  saveCalls = 0;

  async load(runId: string): Promise<RunRecord | undefined> {
    return this.records.get(runId);
  }

  async save(record: RunRecord): Promise<void> {
    this.saveCalls += 1;
    if (this.failOnSaveCalls.has(this.saveCalls)) throw new Error("state persistence failed");
    const saved = structuredClone(record);
    this.records.set(record.run_id, saved);
  }
}

class MemoryArtifacts implements RunArtifacts {
  readonly requests: RunRequest[] = [];

  async writeRequest(request: RunRequest): Promise<string> {
    this.requests.push(structuredClone(request));
    return `/artifacts/${request.run_id}/request.json`;
  }

  constructor(public result: unknown) {}

  async readResult(runId: string): Promise<unknown> {
    return typeof this.result === "function" ? this.result({ run_id: runId }) : this.result;
  }

  async writeResult(_result: RunResult): Promise<void> {}
}

interface FakeIssueOptions {
  fetchContextError?: Error;
  markDoneFailures?: number;
  markSplitProposedFailures?: number;
  markBlockedFailures?: number;
  markBlockedError?: Error;
  publishError?: Error;
  resumable?: boolean;
  questionRounds?: number;
  sizeConflicts?: TaskRef[];
}

function githubError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

class FakeIssueSource implements IssueSource {
  readonly calls: string[] = [];
  readonly questions: string[][] = [];
  readonly pullRequests: PullRequestInput[] = [];
  /** Issues blocked through this port. Like GitHub, a blocked Issue leaves the aidd:run listing. */
  readonly blocked: Array<{ task: TaskRef; message: string; idempotencyKey: string }> = [];

  constructor(private readonly options: FakeIssueOptions = {}) {}

  async listQueued(): Promise<TaskRef[]> {
    return this.options.resumable === true ? [] : [task];
  }

  async listSizeConflicts(): Promise<TaskRef[]> {
    return (this.options.sizeConflicts ?? []).filter((conflict) => !this.blocked.some((entry) => entry.task.issue_number === conflict.issue_number));
  }

  async listResumable(): Promise<TaskRef[]> { return this.options.resumable === true ? [task] : []; }

  async questionRoundCount(): Promise<number> { return this.options.questionRounds ?? 0; }

  async fetchContext(): Promise<IssueContext> {
    if (this.options.fetchContextError !== undefined) throw this.options.fetchContextError;
    return issueContext;
  }

  async markRunning(): Promise<void> {
    this.calls.push("markRunning");
  }

  async markQueued(): Promise<void> { this.calls.push("markQueued"); }

  async markNeedsInfo(_task: TaskRef, questions: string[]): Promise<void> {
    this.calls.push("markNeedsInfo");
    this.questions.push(questions);
  }

  async markBlocked(blockedTask: TaskRef, message: string, idempotencyKey: string): Promise<void> {
    this.calls.push("markBlocked");
    if (this.options.markBlockedError !== undefined) throw this.options.markBlockedError;
    if ((this.options.markBlockedFailures ?? 0) > 0) {
      this.options.markBlockedFailures = (this.options.markBlockedFailures ?? 0) - 1;
      throw new Error("GitHub timeout while marking blocked");
    }
    this.blocked.push({ task: blockedTask, message, idempotencyKey });
  }

  async publishPullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
    this.calls.push("publishPullRequest");
    if (this.options.publishError !== undefined) throw this.options.publishError;
    this.pullRequests.push(input);
    return "https://example.test/o/r/pull/1";
  }

  readonly splitComments: Array<{ comment: string; idempotencyKey: string }> = [];

  async markSplitProposed(_task: TaskRef, comment: string, idempotencyKey: string): Promise<void> {
    this.calls.push("markSplitProposed");
    if ((this.options.markSplitProposedFailures ?? 0) > 0) {
      this.options.markSplitProposedFailures = (this.options.markSplitProposedFailures ?? 0) - 1;
      throw new Error("GitHub timeout while marking split proposed");
    }
    this.splitComments.push({ comment, idempotencyKey });
  }

  async markDone(): Promise<void> {
    this.calls.push("markDone");
    if ((this.options.markDoneFailures ?? 0) > 0) {
      this.options.markDoneFailures = (this.options.markDoneFailures ?? 0) - 1;
      throw new Error("GitHub timeout while marking done");
    }
  }
}

function makePorts(result: unknown, options: { issue?: FakeIssueOptions; runner?: FakeRunnerOptions } = {}) {
  const issue = new FakeIssueSource(options.issue);
  const runner = new FakeRunnerLauncher(result, options.runner);
  const store = new MemoryRunStore();
  const artifacts = new MemoryArtifacts(result);
  let runSequence = 0;
  return {
    issue,
    runner,
    store,
    artifacts,
    createRunId: () => `run-${++runSequence}`,
    now: () => new Date("2026-07-31T00:00:00.000Z"),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:runner",
    adapterVersions: { issue: "fake-1", runner: "fake-1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 3 },
    workspace: (_task: TaskRef, _runId: string) => ({ branch: "aidd/issue-7", artifact_dir: "/artifacts/run-1" }),
    modelDataPolicy: (_repository: string): ModelDataPolicy | undefined => policy,
    splitMessages,
  };
}

/** Echoes its inputs, so a test can see exactly which values reached the texts. */
const splitMessages: SplitMessages = {
  pullRequest: ({ issue_number, doc_path }) => ({ title: `split #${issue_number}`, body: `doc ${doc_path}` }),
  comment: ({ issue_number, pull_request_url, doc_path, split_trigger }) => `comment #${issue_number} ${pull_request_url} ${doc_path} ${split_trigger}`,
};

const policy: ModelDataPolicy = { classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" };

describe("Controller", () => {
  const resolvedConfig = (): RepositoryConfigResolution => ({
    ok: true,
    base_branch: "develop",
    limits: { max_usd: 4, max_wall_clock_seconds: 600, max_attempts: 2 },
    blob_sha: "blob-1",
  });

  it("dispatches with the repository's resolved base branch and limits and publishes against that base", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string) => resolvedConfig(),
    };

    await tick(new Controller(ports));

    const limits = { max_usd: 4, max_wall_clock_seconds: 600, max_attempts: 2 };
    expect(ports.artifacts.requests[0]?.limits).toEqual(limits);
    expect(ports.artifacts.requests[0]?.workspace.base_branch).toBe("develop");
    expect(ports.store.records.get("run-1")).toMatchObject({
      task_limits: limits,
      repository_config: { blob_sha: "blob-1", base_branch: "develop" },
    });
    expect(ports.issue.pullRequests[0]?.base).toBe("develop");
  });

  it("pins the repository's resolved setup into the request, and leaves it out when none is declared", async () => {
    const setup = { commands: ["pip install -r requirements.txt"], allow_install_scripts: false, timeout_seconds: 900 };
    const declared = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string) => ({ ...resolvedConfig(), setup }),
    };
    await tick(new Controller(declared));
    expect(declared.artifacts.requests[0]?.setup).toEqual(setup);

    const undeclared = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string) => resolvedConfig(),
    };
    await tick(new Controller(undeclared));
    expect(undeclared.artifacts.requests[0]).not.toHaveProperty("setup");
  });

  describe("harness verification", () => {
    const verify = { commands: ["npm run lint", "npm test"], timeout_seconds: 600 };
    const passingRuns = {
      runs: [
        { attempt: 1, commands: [{ command: "npm run lint", exit_code: 2, timed_out: false, duration_ms: 900 }] },
        {
          attempt: 2,
          commands: [
            { command: "npm run lint", exit_code: 0, timed_out: false, duration_ms: 1200 },
            { command: "npm test", exit_code: 0, timed_out: false, duration_ms: 34_567 },
          ],
        },
      ],
    };
    const withHarness = (runs: unknown) => {
      const result = succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } });
      return { ...result, artifacts: { ...result.artifacts, harness_verification: JSON.stringify(runs) } };
    };
    const declaredPorts = (result: unknown) => ({
      ...makePorts(result),
      repositoryConfig: (_repository: string) => ({ ...resolvedConfig(), verify }),
    });

    it("pins the declared verify commands into the request, and leaves them out when none are declared", async () => {
      const declared = declaredPorts(withHarness(passingRuns));
      await tick(new Controller(declared));
      expect(declared.artifacts.requests[0]?.verify).toEqual(verify);

      const undeclared = { ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })), repositoryConfig: () => resolvedConfig() };
      await tick(new Controller(undeclared));
      expect(undeclared.artifacts.requests[0]).not.toHaveProperty("verify");
    });

    it("lists the declared commands and their results in a fixed section of the PR body", async () => {
      const ports = declaredPorts(withHarness(passingRuns));

      await tick(new Controller(ports));

      // The review risk section follows; its own tests are under "review risk".
      expect(ports.issue.pullRequests[0]?.body.split("\n\n## リスク判定")[0]).toBe([
        "y",
        "",
        "## 検証",
        "",
        "ハーネスが `.aidd/autopilot.json` の `verify.commands` を順に実行し、すべて終了コード 0 で終わりました (2 回目の実行)。",
        "",
        "- `npm run lint`: 成功 (1.2 秒)",
        "- `npm test`: 成功 (34.6 秒)",
        "",
        "それまでの実行:",
        "- 1 回目: `npm run lint` が終了コード 2 で失敗",
      ].join("\n"));
    });

    it("states in the PR body that harness verification was not declared", async () => {
      const ports = { ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })), repositoryConfig: () => resolvedConfig() };

      await tick(new Controller(ports));

      expect(ports.issue.pullRequests[0]?.body).toContain("## 検証\n\nハーネス検証は宣言されていません");
    });

    it.each([
      ["the artifact is missing", succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })],
      ["the last run failed", withHarness({ runs: [passingRuns.runs[0]] })],
      ["the last run skipped a declared command", withHarness({ runs: [{ attempt: 1, commands: [passingRuns.runs[1]!.commands[0]] }] })],
      ["a command differs from the declaration", withHarness({ runs: [{ attempt: 1, commands: [
        { command: "npm run lint", exit_code: 0, timed_out: false, duration_ms: 1 },
        { command: "true", exit_code: 0, timed_out: false, duration_ms: 1 },
      ] }] })],
      ["a timed-out command reports exit 0", withHarness({ runs: [{ attempt: 1, commands: [
        { command: "npm run lint", exit_code: 0, timed_out: true, duration_ms: 1 },
        { command: "npm test", exit_code: 0, timed_out: false, duration_ms: 1 },
      ] }] })],
    ])("blocks without opening a pull request when %s, whatever the run status says", async (_case, result) => {
      const ports = declaredPorts(result);

      await tick(new Controller(ports));

      expect(ports.issue.pullRequests).toEqual([]);
      expect(ports.issue.blocked[0]?.message).toContain("Harness verification did not pass");
      expect(ports.issue.blocked[0]?.message).toContain("branch aidd/issue-7 was pushed");
    });

    it("quotes a command that contains backticks without breaking the code span", async () => {
      const tricky = { commands: ["echo `date`"], timeout_seconds: 60 };
      const ports = {
        ...makePorts(withHarness({ runs: [{ attempt: 1, commands: [{ command: "echo `date`", exit_code: 0, timed_out: false, duration_ms: 10 }] }] })),
        repositoryConfig: () => ({ ...resolvedConfig(), verify: tricky }),
      };

      await tick(new Controller(ports));

      expect(ports.issue.pullRequests[0]?.body).toContain("- `` echo `date` ``: 成功 (0.0 秒)");
    });
  });

  describe("review risk", () => {
    const model = { level: "low", reasons: ["高リスク領域に該当しない"], checklist: ["変更の意図を確認する"] };
    /** A succeeded result; `trusted` is what the runner parent wrote from ingest (null leaves the field out). */
    const withRisk = (artifacts: Record<string, string>, trusted: string[] | null = []) => {
      const result = succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } });
      return { ...result, artifacts: { ...result.artifacts, ...artifacts }, ...(trusted === null ? {} : { risk_path_matches: trusted }) };
    };
    const riskArtifact = (risk: unknown) => ({ review_risk: JSON.stringify(risk) });
    const lowArtifact = riskArtifact({ level: "low", model, matched_rules: [] });
    const labeledPorts = (result: unknown, mode: "shadow" | "label" | undefined, highRiskPaths: string[] = []) => {
      const labels: Array<{ url: string; label: string }> = [];
      const ports = {
        ...makePorts(result),
        repositoryConfig: () => ({
          ...resolvedConfig(),
          ...(mode === undefined ? {} : { reviewRisk: { mode, high_risk_paths: highRiskPaths } }),
        }),
        pullRequestLabeler: {
          async applyRiskLabel(_task: TaskRef, url: string, label: string) {
            ports.issue.calls.push("applyRiskLabel");
            labels.push({ url, label });
          },
        },
      };
      return { ports, labels };
    };
    const bodyOf = (ports: { issue: { pullRequests: Array<{ body: string }> } }) => ports.issue.pullRequests[0]!.body;

    it("pins the declared policy into the request", async () => {
      const { ports } = labeledPorts(withRisk(lowArtifact), "label", ["src/auth/**"]);

      await tick(new Controller(ports));

      expect(ports.artifacts.requests[0]?.review_risk).toEqual({ mode: "label", high_risk_paths: ["src/auth/**"] });
    });

    it("shows the classification and the checklist in the PR body in shadow mode, and applies no label", async () => {
      const { ports, labels } = labeledPorts(withRisk(lowArtifact), undefined);

      await tick(new Controller(ports));

      const body = bodyOf(ports);
      expect(body.slice(body.indexOf("## リスク判定"))).toBe([
        "## リスク判定",
        "",
        "判定: 低リスク (`aidd:risk-low`)",
        "運用: shadow (判定の記録だけで、ラベルは付けません。`.aidd/autopilot.json` の `review_risk.mode` を `label` にすると付けます)",
        "",
        "人のレビューの振り分けのための参考情報です。承認や自動マージは行いません。",
        "",
        "モデルの判定 (aidd autonomous-review の高リスク領域): 低リスク",
        "- 高リスク領域に該当しない",
        "",
        "高リスクのパス規則に一致した変更はありません (ingest がすべてのコミットで照合)。",
        "",
        "### 確認観点",
        "",
        "- [ ] 変更の意図を確認する",
      ].join("\n"));
      expect(labels).toEqual([]);
      expect(ports.store.records.get("run-1")?.state).toBe("succeeded");
    });

    it("applies the label after the pull request and before marking the Issue done in label mode", async () => {
      const { ports, labels } = labeledPorts(withRisk(lowArtifact, ["src/auth/**"]), "label", ["src/auth/**"]);

      await tick(new Controller(ports));

      expect(labels).toEqual([{ url: "https://example.test/o/r/pull/1", label: "aidd:risk-high" }]);
      expect(ports.issue.calls.filter((call) => ["publishPullRequest", "applyRiskLabel", "markDone"].includes(call)))
        .toEqual(["publishPullRequest", "applyRiskLabel", "markDone"]);
      expect(bodyOf(ports)).toContain("高リスクのパス規則に一致した変更があります (ingest がすべてのコミットで照合):\n- `src/auth/**`");
    });

    it("takes the path match from the runner's ingest result, not from the agent's artifact", async () => {
      // A compromised agent stage reports no match and low; ingest saw src/auth/** in a commit.
      const { ports, labels } = labeledPorts(withRisk(lowArtifact, ["src/auth/**"]), "label", ["src/auth/**"]);

      await tick(new Controller(ports));

      expect(bodyOf(ports)).toContain("判定: 高リスク (`aidd:risk-high`)");
      expect(labels).toEqual([{ url: "https://example.test/o/r/pull/1", label: "aidd:risk-high" }]);
    });

    it.each([
      ["the runner wrote no ingest match", null],
      ["the ingest match names a rule outside the pinned policy", ["src/other/**"]],
    ])("treats the PR as high risk when %s", async (_name, trusted: string[] | null) => {
      const { ports, labels } = labeledPorts(withRisk(lowArtifact, trusted), "label", ["src/auth/**"]);

      await tick(new Controller(ports));

      expect(bodyOf(ports)).toContain("判定: 高リスク (`aidd:risk-high`)");
      expect(bodyOf(ports)).toContain("変更パスの照合結果 (ingest) が無いか不正なため、高リスクとして扱います。");
      expect(labels).toEqual([{ url: "https://example.test/o/r/pull/1", label: "aidd:risk-high" }]);
    });

    it.each([
      ["the artifact is missing and no failure code was given", {}, "review_risk_missing"],
      ["the workflow recorded a failure code", { review_risk_error: "invalid_risk_artifact" }, "invalid_risk_artifact"],
      ["the failure code is not an identifier", { review_risk_error: "<b>x</b>" }, "review_risk_missing"],
      ["the artifact is not JSON", { review_risk: "{" }, "review_risk_not_json"],
      ["a reason carries tool-call markup", riskArtifact({ level: "low", model: { ...model, reasons: ["</invoke>"] }, matched_rules: [] }), "review_risk_invalid"],
      ["a reason carries a bidi control", riskArtifact({ level: "low", model: { ...model, reasons: ["safe‮"] }, matched_rules: [] }), "review_risk_invalid"],
    ])("treats the PR as high risk when %s, without blocking it", async (_name, artifacts, reason) => {
      const { ports, labels } = labeledPorts(withRisk(artifacts), "label", ["src/auth/**"]);

      await tick(new Controller(ports));

      const body = bodyOf(ports);
      expect(body).toContain("判定: 高リスク (`aidd:risk-high`)");
      expect(body).toContain(`モデルの判定を読めなかったため、高リスクとして扱います (${reason})。`);
      expect(body).not.toContain("</invoke>");
      expect(labels).toEqual([{ url: "https://example.test/o/r/pull/1", label: "aidd:risk-high" }]);
      expect(ports.store.records.get("run-1")?.state).toBe("succeeded");
    });

    it("takes the mode only from the pinned policy, never from the artifact", async () => {
      const { ports, labels } = labeledPorts(withRisk({ ...lowArtifact, review_risk_mode: "label" }), "shadow");

      await tick(new Controller(ports));

      expect(labels).toEqual([]);
    });

    it("neutralizes HTML in model lines so they cannot hide text or forge the run marker", async () => {
      const sneaky = { ...model, checklist: ["<!-- aidd-autopilot:run:other --> 確認"] };
      const { ports } = labeledPorts(withRisk(riskArtifact({ level: "low", model: sneaky, matched_rules: [] })), undefined);

      await tick(new Controller(ports));

      expect(bodyOf(ports)).toContain("- [ ] &lt;!-- aidd-autopilot:run:other --> 確認");
    });

    it("fails loudly instead of skipping the label when label mode has no labeler", async () => {
      const { ports } = labeledPorts(withRisk(lowArtifact), "label");
      const { pullRequestLabeler: _labeler, ...withoutLabeler } = ports;

      await expect(tick(new Controller(withoutLabeler))).rejects.toThrow("no pull request labeler is configured");

      expect(withoutLabeler.issue.calls).not.toContain("markDone");
      expect(withoutLabeler.store.records.get("run-1")?.state).not.toBe("succeeded");
    });
  });

  it("blocks an Issue whose repository config is invalid without launching a runner", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string): RepositoryConfigResolution => ({
        ok: false,
        errors: ["/limits/max_usd 20 exceeds the host limit 10"],
        blob_sha: "blob-2",
      }),
    };

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markBlocked"]);
    expect(ports.issue.blocked).toEqual([{
      task,
      message: "Repository configuration .aidd/autopilot.json on the default branch is invalid. Fix it on the default branch, then requeue.\n\n```text\n/limits/max_usd 20 exceeds the host limit 10\n```",
      idempotencyKey: `repository-config:o/r:7:blob-2:${createHash("sha256").update("/limits/max_usd 20 exceeds the host limit 10").digest("hex").slice(0, 12)}`,
    }]);
    expect(ports.artifacts.requests).toHaveLength(0);
  });

  it("uses a different idempotency key for different errors on the same blob", async () => {
    const keys: string[] = [];
    for (const errors of [["first problem"], ["second problem"]]) {
      const ports = {
        ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
        repositoryConfig: (_repository: string): RepositoryConfigResolution => ({ ok: false, errors, blob_sha: null }),
      };
      await tick(new Controller(ports));
      keys.push(ports.issue.blocked[0]!.idempotencyKey);
    }

    expect(keys[0]).toMatch(/^repository-config:o\/r:7:none:[0-9a-f]{12}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("puts repository-supplied error text only inside a fence it cannot close", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string): RepositoryConfigResolution => ({
        ok: false,
        errors: ["unknown key @octocat ```` then more", "second"],
        blob_sha: null,
      }),
    };

    await tick(new Controller(ports));

    const message = ports.issue.blocked[0]!.message;
    const lines = message.split("\n");
    const fences = lines.flatMap((line, index) => (line.startsWith("```") ? [index] : []));
    expect(fences).toHaveLength(2);
    const body = lines.slice(fences[0]! + 1, fences[1]);
    expect(body).toEqual(["unknown key @octocat ` then more", "second"]);
    expect(message.indexOf("@octocat")).toBeGreaterThan(message.indexOf("```text"));
    expect(lines.slice(0, fences[0]).join("\n")).not.toContain("@octocat");
  });

  it("keeps the pinned base branch when a run is retried", async () => {
    const ports = { ...makePorts(retryableModelFailure("rate limited")), repositoryConfig: (_repository: string) => resolvedConfig() };
    const controller = new Controller(ports);
    await tick(controller);
    const waiting = ports.store.records.get("run-1")!;
    delete waiting.next_attempt_at;

    await controller.retry("run-1");

    expect(ports.artifacts.requests[1]?.workspace.base_branch).toBe("develop");
    expect(ports.artifacts.requests[1]?.limits.max_attempts).toBe(2);
  });

  it("pins per-size budgets and lowers each by what earlier executions consumed on retry", async () => {
    const limits = { max_usd: 6, max_wall_clock_seconds: 600, max_attempts: 2, max_usd_by_size: { S: 2, M: 4, L: 6 } };
    const failure = retryableModelFailure("rate limited");
    const ports = {
      ...makePorts({ ...failure, artifacts: { ...failure.artifacts, total_cost: "2.5" } }),
      repositoryConfig: (_repository: string): RepositoryConfigResolution => ({ ok: true, base_branch: "develop", limits, blob_sha: "blob-1" }),
    };
    const controller = new Controller(ports);
    await tick(controller);
    const waiting = ports.store.records.get("run-1")!;
    delete waiting.next_attempt_at;

    await controller.retry("run-1");

    expect(ports.artifacts.requests[0]?.limits).toEqual(limits);
    expect(waiting.task_limits).toEqual(limits);
    expect(ports.artifacts.requests[1]?.limits).toMatchObject({ max_usd: 3.5, max_usd_by_size: { S: 0, M: 1.5, L: 3.5 } });
  });

  it("publishes against main when the request has no base branch", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));

    await tick(new Controller(ports));

    expect(ports.artifacts.requests[0]?.workspace).not.toHaveProperty("base_branch");
    expect(ports.issue.pullRequests[0]?.base).toBe("main");
  });

  it("builds a task-specific workspace for the request", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/run-1-issue-7", pr: { title: "x", body: "y" } })),
      workspace: (selectedTask: TaskRef, runId: string) => ({
        branch: `aidd/${runId}-issue-${selectedTask.issue_number}`,
        artifact_dir: `/artifacts/${runId}`,
      }),
    };

    await tick(new Controller(ports));

    expect(ports.artifacts.requests[0]?.workspace).toEqual({
      branch: "aidd/run-1-issue-7",
      artifact_dir: "/artifacts/run-1",
    });
    expect(ports.issue.calls).toEqual(["markRunning", "publishPullRequest", "markDone"]);
  });

  it("copies the approved model data policy into the run record at dispatch", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));

    await tick(new Controller(ports));

    expect(ports.store.records.get("run-1")?.model_data_policy).toEqual(policy);
  });

  it("pins the runner and proxy image digests in the run record at dispatch", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      proxyImageDigest: "sha256:proxy",
    };

    await tick(new Controller(ports));

    expect(ports.store.records.get("run-1")).toMatchObject({ runner_image_digest: "sha256:runner", proxy_image_digest: "sha256:proxy" });
  });

  it("refuses to dispatch a repository without an approved model data policy", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    ports.modelDataPolicy = () => undefined;

    await expect(tick(new Controller(ports))).rejects.toThrow("no model data policy for o/r");

    expect(ports.issue.calls).toEqual([]);
    expect(ports.runner.launches).toBe(0);
    expect(ports.store.records.size).toBe(0);
  });

  it("creates a PR and then marks the issue done for a succeeded result", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "publishPullRequest", "markDone"]);
  });

  it("does not trust a collected success when authenticated artifacts are unavailable", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    ports.artifacts.result = undefined;

    await tick(new Controller(ports));

    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("blocks a run when authenticated artifact verification rejects the bundle", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    ports.artifacts.result = () => { throw new Error("artifact manifest digest mismatch"); };

    await tick(new Controller(ports));

    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });

  it("blocks a conflicting-size Issue exactly once and still dispatches the other Issues", async () => {
    const conflict: TaskRef = { provider: "github", repository: "o/r", issue_number: 8 };
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { sizeConflicts: [conflict] },
    });
    const controller = new Controller(ports);

    await tick(controller);

    expect(ports.issue.blocked).toEqual([
      expect.objectContaining({ task: conflict, idempotencyKey: "size-conflict:o/r:8" }),
    ]);
    expect(ports.artifacts.requests.map((request) => request.task.issue_number)).toEqual([7]);
    await expect(ports.issue.listSizeConflicts()).resolves.toEqual([]);
  });

  it("keeps a conflicting-size Issue queued when GitHub refuses the block, and dispatches the others", async () => {
    const conflict: TaskRef = { provider: "github", repository: "o/r", issue_number: 8 };
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { sizeConflicts: [conflict], markBlockedFailures: 1 },
    });

    await tick(new Controller(ports));

    expect(ports.artifacts.requests.map((request) => request.task.issue_number)).toEqual([7]);
    expect(ports.issue.blocked).toEqual([]);
    await expect(ports.issue.listSizeConflicts()).resolves.toEqual([conflict]);
  });

  it("requeues a needs-info task after a verified human reply", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { resumable: true },
    });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markQueued", "markRunning", "publishPullRequest", "markDone"]);
  });

  it("blocks a needs-info task after two durable question rounds", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { resumable: true, questionRounds: 2 },
    });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markBlocked"]);
    expect(ports.runner.launches).toBe(0);
  });

  it("cleans up the runner only after the collected result is durably saved", async () => {
    let resultWasDurableAtCleanup = false;
    let ports: ReturnType<typeof makePorts>;
    ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: {
        onCleanup: () => {
          resultWasDurableAtCleanup = ports.store.records.get("run-1")?.result !== undefined;
        },
      },
    });

    await tick(new Controller(ports));

    expect(resultWasDurableAtCleanup).toBe(true);
    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
  });

  it("copies the result's egress denial count onto the run record", async () => {
    const ports = makePorts({ ...succeededResult({ branch: "aidd/issue-8", pr: { title: "x", body: "y" } }), egress_denied_count: 3 });

    await tick(new Controller(ports));

    expect(ports.store.records.get("run-1")).toMatchObject({ egress_denied_count: 3 });
  });

  it("recovers from a crash-window cleanup failure without collecting the result again", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { cleanupFailures: 1 },
    });
    const controller = new Controller(ports);

    await expect(tick(controller)).rejects.toThrow("Runner cleanup failed");
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "collecting", result: { status: "succeeded" } });
    expect(ports.runner.collectedRuns).toHaveLength(1);

    await controller.reconcile("run-1");

    expect(ports.runner.collectedRuns).toHaveLength(1);
    expect(ports.runner.cleanedRuns).toHaveLength(2);
    expect(ports.store.records.get("run-1")?.state).toBe("succeeded");
  });

  it("cleans up when the runner result is unreadable", async () => {
    const ports = makePorts(undefined, { runner: { collectError: new Error("Runner exited without a readable result") } });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      runner_cleanup_completed: true,
    });
  });

  it("keeps the runner recoverable when collection fails transiently", async () => {
    const ports = makePorts(undefined, { runner: { collectError: new Error("Docker daemon unavailable") } });

    await expect(tick(new Controller(ports))).rejects.toThrow("Docker daemon unavailable");

    expect(ports.runner.cleanedRuns).toEqual([]);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "collecting",
      runner_cleanup_completed: false,
    });
  });

  it("cleans up even when blocking an invalid runner result fails, and keeps the notice pending", async () => {
    const ports = makePorts({ schema_version: 1, run_id: "run-1", status: "succeeded" }, {
      issue: { markBlockedFailures: 1 },
    });

    await expect(tick(new Controller(ports))).rejects.toThrow("GitHub timeout while marking blocked");

    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "collecting",
      runner_cleanup_completed: true,
      pending_notice: { kind: "blocked" },
    });
  });

  it("keeps a blocked notice pending until GitHub accepts it, then finishes the run", async () => {
    const ports = makePorts({ schema_version: 1, run_id: "run-1", status: "succeeded" }, {
      issue: { markBlockedFailures: 1 },
    });
    const controller = new Controller(ports);
    await expect(tick(controller)).rejects.toThrow("GitHub timeout while marking blocked");

    await controller.reconcile("run-1");

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked", "markBlocked"]);
    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
    const record = ports.store.records.get("run-1");
    expect(record).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
    expect(record?.pending_notice).toBeUndefined();
  });

  it("finishes a run as blocked with a recorded error when GitHub rejects the notice permanently", async () => {
    const ports = makePorts({ schema_version: 1, run_id: "run-1", status: "succeeded" }, {
      issue: { markBlockedError: githubError("Not Found", 404) },
    });

    await tick(new Controller(ports));

    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      runner_cleanup_completed: true,
      notification_error: expect.stringContaining("Not Found"),
    });
    expect(ports.store.records.get("run-1")?.pending_notice).toBeUndefined();
  });

  it("blocks a run whose PR creation GitHub rejects permanently and releases its runner", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { publishError: githubError("Validation Failed", 422) },
    });

    await expect(tick(new Controller(ports))).resolves.toBeUndefined();

    expect(ports.issue.calls).toEqual(["markRunning", "publishPullRequest", "markBlocked"]);
    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });

  it("blocks a run after a bounded number of transient reconcile failures", async () => {
    const ports = makePorts(undefined, { runner: { collectError: new Error("Docker daemon unavailable") } });
    const controller = new Controller(ports);

    await expect(tick(controller)).rejects.toThrow("Docker daemon unavailable");
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      await expect(controller.reconcile("run-1")).rejects.toThrow("Docker daemon unavailable");
    }
    await controller.reconcile("run-1");

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      transient_failures: 5,
      runner_cleanup_completed: true,
    });
  });

  it("does not relaunch a retry before its persisted backoff has elapsed", async () => {
    const ports = makePorts(retryableModelFailure("rate limited"));
    const clock = { now: new Date("2026-07-31T00:00:00.000Z") };
    const controller = new Controller({ ...ports, now: () => clock.now });
    await tick(controller);

    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "retry_wait",
      next_attempt_at: "2026-07-31T00:00:30.000Z",
    });
    clock.now = new Date("2026-07-31T00:00:10.000Z");
    await controller.retry("run-1");
    expect(ports.runner.launches).toBe(1);

    clock.now = new Date("2026-07-31T00:00:30.000Z");
    await controller.retry("run-1");
    expect(ports.runner.launches).toBe(2);
  });

  it("cleans up a launched runner when persisting the running state fails", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    // Saves: queued (dispatch), starting (worker), running (after launch).
    ports.store.failOnSaveCalls.add(3);

    await expect(tick(new Controller(ports))).rejects.toThrow("state persistence failed");

    expect(ports.runner.launches).toBe(1);
    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
  });

  it("recovers a starting record left by a crash after Docker launch", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    const request: RunRequest = {
      schema_version: 1,
      run_id: "run-1",
      task,
      issue_context: issueContext,
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 3 },
      workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts/run-1" },
    };
    await ports.store.save({
      run_id: "run-1",
      state: "starting",
      state_changed_at: "2026-07-31T00:00:00.000Z",
      attempt: 0,
      workflow: request.workflow,
      runner_image_digest: "sha256:runner",
      adapter_versions: { issue: "fake-1", runner: "fake-1" },
      request,
      runner_cleanup_completed: false,
    });

    await new Controller(ports).reconcile("run-1");

    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      runner_cleanup_completed: true,
    });
  });

  it("posts questions without starting another runner", async () => {
    const ports = makePorts(needsInfoResult(["対象環境は?"]));

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markNeedsInfo"]);
    expect(ports.issue.questions).toEqual([["対象環境は?"]]);
    expect(ports.runner.launches).toBe(1);
  });

  it.each([
    ["omits", {}],
    ["contains non-JSON", { questions: "not json" }],
    ["contains an empty array", { questions: "[]" }],
  ])("blocks a needs_info result that %s questions", async (_description, artifacts) => {
    const ports = makePorts({
      schema_version: 1,
      run_id: "run-1",
      status: "needs_info",
      finished_at: "2026-07-31T00:00:00.000Z",
      artifacts,
    });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.issue.questions).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("does not start or notify a run when GitHub fails before markRunning", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { fetchContextError: new Error("GitHub timeout") },
    });

    await expect(tick(new Controller(ports))).rejects.toThrow("GitHub timeout");

    expect(ports.issue.calls).toEqual([]);
    expect(ports.runner.launches).toBe(0);
    expect(ports.store.records.size).toBe(0);
  });

  it("marks the issue blocked when runner launch fails after persisting the request", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { launchError: new Error("runner launch timeout") },
    });

    await tick(new Controller(ports));

    expect(ports.artifacts.requests).toHaveLength(1);
    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("keeps the delivered block message on the blocked record so status can show why", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { launchError: new Error("runner launch timeout") },
    });

    await tick(new Controller(ports));

    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      block_reason: "Runner launch failed: runner launch timeout",
    });
    expect(ports.store.records.get("run-1")?.pending_notice).toBeUndefined();
  });

  it("blocks a launcher response whose run id differs from the persisted request", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { launchedRun: { run_id: "run-other" } },
    });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.runner.collectedRuns).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("blocks an invalid collected result without using its contents", async () => {
    const ports = makePorts({ schema_version: 1, run_id: "run-1", status: "succeeded" });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
    expect(ports.store.records.get("run-1")?.result).toBeUndefined();
    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
  });

  it("persists and retries cleanup after an invalid collected result", async () => {
    const ports = makePorts({ schema_version: 1, run_id: "run-1", status: "succeeded" }, {
      runner: { cleanupFailures: 1 },
    });
    const controller = new Controller(ports);

    await expect(tick(controller)).rejects.toThrow("Runner cleanup failed");
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      runner_cleanup_completed: false,
    });

    await controller.reconcile("run-1");

    expect(ports.runner.cleanedRuns).toHaveLength(2);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "blocked",
      runner_cleanup_completed: true,
    });
  });

  it("blocks a schema-valid result for a different run before publishing a PR", async () => {
    const ports = makePorts(succeededResult({
      runId: "run-other",
      branch: "aidd/issue-999",
      pr: { title: "wrong", body: "wrong" },
    }));

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("blocks a result that tries to publish from outside the requested workspace branch", async () => {
    const ports = makePorts(succeededResult({ branch: "main", pr: { title: "wrong", body: "wrong" } }));

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("blocks a succeeded result that omits required PR artifacts", async () => {
    const ports = makePorts({
      schema_version: 1,
      run_id: "run-1",
      status: "succeeded",
      finished_at: "2026-07-31T00:00:00.000Z",
      artifacts: {},
    });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("moves a retryable model failure to retry_wait without a terminal notification", async () => {
    const ports = makePorts(retryableModelFailure("rate limited"));

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning"]);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "retry_wait", attempt: 1 });
  });

  it("moves a retryable external failure to retry_wait", async () => {
    const ports = makePorts({
      schema_version: 1,
      run_id: "run-1",
      status: "failed",
      finished_at: "2026-07-31T00:00:00.000Z",
      artifacts: { failure_kind: "retryable_external", failure_code: "branch_push_failed", total_cost: "0" },
    });

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning"]);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "retry_wait", attempt: 1 });
  });

  it("fails closed when a durable retry_wait record exhausts its attempt limit", async () => {
    const ports = makePorts(retryableModelFailure("rate limited"));
    ports.limits.max_attempts = 1;
    const controller = new Controller(ports);
    await tick(controller);

    await controller.retry("run-1");

    expect(ports.issue.calls).toEqual(["markRunning", "markBlocked"]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
    expect(ports.runner.launches).toBe(1);
  });

  it("names the last retryable cause in the notice when the retry limit is exhausted", async () => {
    const ports = makePorts(retryableModelFailure("model API returned 529 overloaded"));
    ports.limits.max_attempts = 1;
    const controller = new Controller(ports);
    await tick(controller);

    await controller.retry("run-1");

    expect(ports.issue.blocked.at(-1)?.message).toBe("Runner retry limit exhausted: model API returned 529 overloaded");
  });

  it("keeps the retry scheduled when persisting the atomic relaunch transition fails", async () => {
    const ports = makePorts(retryableModelFailure("rate limited"));
    const clock = { now: new Date("2026-07-31T00:00:00.000Z") };
    const controller = new Controller({ ...ports, now: () => clock.now });
    await tick(controller);
    clock.now = new Date("2026-07-31T00:00:30.000Z");
    ports.store.failOnSaveCalls.add(ports.store.saveCalls + 1);

    await expect(controller.retry("run-1")).rejects.toThrow("state persistence failed");

    expect(ports.store.records.get("run-1")).toMatchObject({ state: "retry_wait", attempt: 1 });
    expect(ports.store.records.size).toBe(1);
  });

  it("uses a fresh execution id and artifact directory for each retry attempt", async () => {
    let nextId = 0;
    let currentTime = new Date("2026-07-31T00:00:00.000Z");
    const ports = makePorts((run: { run_id: string }) => {
      if (run.run_id !== "execution-1") {
        return succeededResult({ runId: run.run_id, branch: `aidd/${run.run_id}`, pr: { title: "x", body: "y" } });
      }
      const failure = retryableModelFailure("rate limited", run.run_id);
      return { ...failure, artifacts: { ...failure.artifacts, total_cost: "9" } };
    });
    ports.createRunId = () => `execution-${++nextId}`;
    ports.now = () => currentTime;
    ports.limits.max_usd = 10;
    ports.limits.max_wall_clock_seconds = 60;
    ports.workspace = (_task: TaskRef, executionId: string) => ({
      branch: `aidd/${executionId}`,
      artifact_dir: `/artifacts/${executionId}`,
    });
    const controller = new Controller(ports);

    await tick(controller);
    currentTime = new Date("2026-07-31T00:00:30.000Z");
    await controller.retry("execution-1");

    expect(ports.artifacts.requests.map(({ run_id }) => run_id)).toEqual(["execution-1", "execution-2"]);
    expect(ports.runner.launchedPaths).toEqual([
      "/artifacts/execution-1/request.json",
      "/artifacts/execution-2/request.json",
    ]);
    expect(ports.store.records.size).toBe(1);
    expect(ports.store.records.get("execution-1")).toMatchObject({
      state: "succeeded",
      execution_ids: ["execution-1", "execution-2"],
      request: { run_id: "execution-2" },
      consumed_usd: 9,
    });
    expect(ports.artifacts.requests[1]?.limits).toEqual({
      max_usd: 1,
      max_wall_clock_seconds: 30,
      max_attempts: 3,
    });
  });

  it("reuses a recorded PR URL after a crash instead of creating another PR", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      issue: { markDoneFailures: 1 },
    });
    const controller = new Controller(ports);

    await expect(tick(controller)).rejects.toThrow("GitHub timeout while marking done");
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "collecting",
      pull_request_url: "https://example.test/o/r/pull/1",
    });

    await controller.reconcile("run-1");

    expect(ports.issue.pullRequests).toEqual([{
      branch: "aidd/issue-7",
      base: "main",
      title: "x",
      body: expect.stringMatching(/^y\n\n## 検証\n/),
      idempotency_key: "run-1",
    }]);
    expect(ports.runner.collectedRuns).toHaveLength(1);
    expect(ports.issue.calls.filter((call) => call === "markDone")).toHaveLength(2);
    expect(ports.store.records.get("run-1")?.state).toBe("succeeded");
  });
});

describe("Controller emergency stop", () => {
  it("cleans up an in-flight run, blocks it with the reason, and never publishes", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const collect = ports.runner.collect.bind(ports.runner);
    ports.runner.collect = async (run) => {
      await held;
      return collect(run);
    };
    const controller = new Controller(ports);

    const ticking = tick(controller);
    await vi.waitFor(() => expect(ports.store.records.get("run-1")?.state).toBe("collecting"));
    await controller.stopRun("run-1", "Emergency stop: test");
    release();
    await ticking;

    expect(ports.runner.cleanedRuns).toEqual([{ run_id: "run-1" }]);
    expect(ports.issue.blocked).toEqual([expect.objectContaining({ message: "Emergency stop: test", idempotencyKey: "run-1" })]);
    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.issue.calls).not.toContain("publishPullRequest");
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });

  it("reports only the stop reason when the in-flight collect fails because the stop removed its containers", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ports.runner.collect = async () => {
      await held;
      throw new Error("Runner container vanished during the agent stage");
    };
    const controller = new Controller(ports);
    const ticking = tick(controller).catch(() => undefined);
    await vi.waitFor(() => expect(ports.store.records.get("run-1")?.state).toBe("collecting"));

    await controller.stopRun("run-1", "Emergency stop: race");
    release();
    await ticking;

    expect(ports.issue.blocked.map((entry) => entry.message)).toEqual(["Emergency stop: race"]);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
  });

  it("blocks a run waiting for retry without launching it again", async () => {
    const ports = makePorts(retryableModelFailure("model overloaded"));
    await tick(new Controller(ports));
    expect(ports.store.records.get("run-1")?.state).toBe("retry_wait");
    const launchesBefore = ports.runner.launches;

    await new Controller(ports).stopRun("run-1", "Emergency stop: retry");

    expect(ports.runner.launches).toBe(launchesBefore);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
    expect(ports.issue.blocked.at(-1)?.message).toBe("Emergency stop: retry");
  });

  it("keeps the run non-terminal when cleanup fails, and a repeated stop finishes it", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { cleanupFailures: 1 },
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const collect = ports.runner.collect.bind(ports.runner);
    ports.runner.collect = async (run) => {
      await held;
      return collect(run);
    };
    const controller = new Controller(ports);
    const ticking = tick(controller).catch(() => undefined);
    await vi.waitFor(() => expect(ports.store.records.get("run-1")?.state).toBe("collecting"));

    await expect(controller.stopRun("run-1", "Emergency stop: flaky")).rejects.toThrow("Runner cleanup failed");
    expect(ports.store.records.get("run-1")?.state).toBe("collecting");
    expect(ports.issue.blocked).toEqual([]);

    await controller.stopRun("run-1", "Emergency stop: flaky");
    release();
    await ticking;

    expect(ports.store.records.get("run-1")).toMatchObject({ state: "blocked", runner_cleanup_completed: true });
    expect(ports.issue.blocked).toEqual([expect.objectContaining({ message: "Emergency stop: flaky" })]);
    expect(ports.issue.pullRequests).toEqual([]);
  });

  it("leaves a run that already finished unchanged", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));
    await tick(new Controller(ports));
    const before = ports.store.records.get("run-1");

    await new Controller(ports).stopRun("run-1", "Emergency stop: late");

    expect(ports.store.records.get("run-1")).toEqual(before);
    expect(ports.issue.blocked).toEqual([]);
  });
});

describe("Controller split proposals", () => {
  function splitResult(artifacts: Record<string, string>): RunResult {
    return {
      schema_version: 1,
      run_id: "run-1",
      status: "split_proposed",
      finished_at: "2026-07-31T00:00:00.000Z",
      artifacts: { total_cost: "1.5", ...artifacts },
    };
  }
  const valid = { branch: "aidd/issue-7", doc_path: "docs/design/large.md", split_trigger: "review" };

  it("opens the design-document pull request, comments, and ends the run as split_proposed", async () => {
    const ports = makePorts(splitResult({ ...valid, pr_title: "model title", pr_body: "model body" }));

    await tick(new Controller(ports));

    expect(ports.issue.calls).toEqual(["markRunning", "publishPullRequest", "markSplitProposed"]);
    expect(ports.issue.pullRequests).toEqual([{
      branch: "aidd/issue-7",
      base: "main",
      title: "split #7",
      body: "doc docs/design/large.md",
      idempotency_key: "run-1",
    }]);
    expect(ports.issue.splitComments).toEqual([{
      comment: "comment #7 https://example.test/o/r/pull/1 docs/design/large.md review",
      idempotencyKey: "run-1",
    }]);
    expect(ports.store.records.get("run-1")).toMatchObject({
      state: "split_proposed",
      pull_request_url: "https://example.test/o/r/pull/1",
      consumed_usd: 1.5,
    });
  });

  it("notifies the split proposal with its design pull request, and no pull_request_created", async () => {
    const events: NotificationEvent[] = [];
    const ports = makePorts(splitResult(valid));

    await tick(new Controller({ ...ports, notifier: { notify: async (event) => { events.push(event); } } }));

    expect(events).toEqual([{
      type: "split_proposed",
      id: "run-1:split_proposed",
      occurred_at: "2026-07-31T00:00:00.000Z",
      repository: "o/r",
      issue_number: 7,
      run_id: "run-1",
      pull_request_url: "https://example.test/o/r/pull/1",
    }]);
  });

  it.each([
    ["branch", { doc_path: valid.doc_path, split_trigger: "review" }],
    ["doc_path", { branch: valid.branch, split_trigger: "review" }],
    ["split_trigger", { branch: valid.branch, doc_path: valid.doc_path }],
  ])("blocks a split_proposed result without %s", async (name, artifacts) => {
    const ports = makePorts(splitResult(artifacts));

    await tick(new Controller(ports));

    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.issue.blocked).toEqual([expect.objectContaining({ message: `Invalid split proposal: missing ${name}` })]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it.each([
    ["doc_path", { ...valid, doc_path: "docs/../secrets.md" }],
    ["doc_path", { ...valid, doc_path: "docs/design/Large.md" }],
    ["doc_path", { ...valid, doc_path: "docs/design/a.md\nInjected" }],
    ["doc_path", { ...valid, doc_path: "/etc/design.md" }],
    ["doc_path", { ...valid, doc_path: "docs/design/a.txt" }],
    ["branch", { ...valid, branch: "aidd/other" }],
    ["split_trigger", { ...valid, split_trigger: "model" }],
  ])("blocks a split_proposed result whose %s fails the check, naming only the check", async (name, artifacts) => {
    const ports = makePorts(splitResult(artifacts));

    await tick(new Controller(ports));

    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.issue.blocked).toEqual([expect.objectContaining({ message: `Invalid split proposal: ${name}` })]);
  });

  it("does not open a second pull request or comment when the label update fails and the run is reconciled again", async () => {
    const ports = makePorts(splitResult(valid), { issue: { markSplitProposedFailures: 1 } });
    const controller = new Controller(ports);

    await tick(controller).catch(() => undefined);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "collecting", pull_request_url: "https://example.test/o/r/pull/1" });

    await controller.reconcile("run-1");

    expect(ports.issue.pullRequests).toHaveLength(1);
    expect(ports.issue.splitComments).toHaveLength(1);
    expect(ports.store.records.get("run-1")?.state).toBe("split_proposed");
  });

  it("does not publish a split proposal while an emergency stop is in force", async () => {
    let stopped: string | undefined;
    const ports = { ...makePorts(splitResult(valid)), emergencyStop: async () => stopped };
    ports.runner.collect = async () => {
      stopped = "Emergency stop: split";
      return undefined;
    };

    await tick(new Controller(ports));

    expect(ports.issue.pullRequests).toEqual([]);
    expect(ports.issue.splitComments).toEqual([]);
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });
});

describe("Controller notifications", () => {
  class RecordingNotifier implements Notifier {
    readonly events: NotificationEvent[] = [];
    constructor(private readonly failure?: Error) {}
    async notify(event: NotificationEvent): Promise<void> {
      this.events.push(structuredClone(event));
      if (this.failure !== undefined) throw this.failure;
    }
  }
  const at = "2026-07-31T00:00:00.000Z";

  it("notifies a created pull request with the run id as its idempotent id", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "secret body" } }));

    await tick(new Controller({ ...ports, notifier }));

    expect(notifier.events).toEqual([{
      type: "pull_request_created",
      id: "run-1:pull_request_created",
      occurred_at: at,
      repository: "o/r",
      issue_number: 7,
      run_id: "run-1",
      pull_request_url: "https://example.test/o/r/pull/1",
    }]);
    expect(JSON.stringify(notifier.events)).not.toContain("secret body");
  });

  it("notifies needs-info without the questions", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts(needsInfoResult(["What is the private detail?"]));

    await tick(new Controller({ ...ports, notifier }));

    expect(notifier.events).toEqual([{ type: "needs_info", id: "run-1:needs_info", occurred_at: at, repository: "o/r", issue_number: 7, run_id: "run-1" }]);
  });

  it("notifies a runner-reported block with a controller-authored reason, never the runner message", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts({
      schema_version: 1,
      run_id: "run-1",
      status: "blocked",
      finished_at: at,
      artifacts: { message: "model output that must not leave" },
    });

    await tick(new Controller({ ...ports, notifier }));

    expect(notifier.events).toEqual([{
      type: "blocked",
      id: "run-1:blocked",
      occurred_at: at,
      repository: "o/r",
      issue_number: 7,
      run_id: "run-1",
      reason_code: "workflow_blocked",
      reason: BLOCK_REASONS.workflow_blocked,
    }]);
  });

  it("notifies a controller block with its reason code once the notice is delivered", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { launchError: new Error("runner launch timeout") },
    });

    await tick(new Controller({ ...ports, notifier }));

    expect(notifier.events).toEqual([expect.objectContaining({ type: "blocked", id: "run-1:blocked", reason_code: "launch_failed", reason: BLOCK_REASONS.launch_failed })]);
  });

  it("does not notify a block GitHub has not accepted yet, and notifies it once delivered", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { launchError: new Error("runner launch timeout") },
      issue: { markBlockedFailures: 1 },
    });
    const controller = new Controller({ ...ports, notifier });

    await expect(tick(controller)).rejects.toThrow("GitHub timeout");
    expect(notifier.events).toEqual([]);

    await controller.reconcile("run-1");
    expect(notifier.events.map((event) => event.id)).toEqual(["run-1:blocked"]);
  });

  it("notifies an emergency-stop block with the emergency_stop code", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts(retryableModelFailure("model overloaded"));
    await tick(new Controller(ports));

    await new Controller({ ...ports, notifier }).stopRun("run-1", "Emergency stop: operator text");

    expect(notifier.events).toEqual([expect.objectContaining({ type: "blocked", run_id: "run-1", reason_code: "emergency_stop", reason: BLOCK_REASONS.emergency_stop })]);
  });

  it("derives a code for a pending notice recorded before notices had codes", async () => {
    const notifier = new RecordingNotifier();
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), {
      runner: { launchError: new Error("runner launch timeout") },
      issue: { markBlockedFailures: 1 },
    });
    await expect(tick(new Controller(ports))).rejects.toThrow("GitHub timeout");
    const { code: _code, ...legacyNotice } = ports.store.records.get("run-1")!.pending_notice!;
    ports.store.records.set("run-1", { ...ports.store.records.get("run-1")!, pending_notice: legacyNotice });

    await new Controller({ ...ports, notifier }).reconcile("run-1");

    expect(notifier.events).toEqual([expect.objectContaining({ type: "blocked", reason_code: "reconcile_failed", reason: BLOCK_REASONS.reconcile_failed })]);
  });

  it("notifies an Issue blocked before any run with the block's idempotency key", async () => {
    const notifier = new RecordingNotifier();
    const conflict: TaskRef = { provider: "github", repository: "o/r", issue_number: 9 };
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }), { issue: { sizeConflicts: [conflict] } });

    await new Controller({ ...ports, notifier }).dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 0 });

    expect(notifier.events).toEqual([{
      type: "blocked",
      id: "issue:size-conflict:o/r:9",
      occurred_at: at,
      repository: "o/r",
      issue_number: 9,
      reason_code: "size_conflict",
      reason: BLOCK_REASONS.size_conflict,
    }]);
  });

  it("finishes every transition when the notifier throws", async () => {
    const notifier = new RecordingNotifier(new Error("webhook down"));
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));

    await tick(new Controller({ ...ports, notifier }));

    expect(notifier.events).toHaveLength(1);
    expect(ports.issue.calls).toContain("markDone");
    expect(ports.store.records.get("run-1")?.state).toBe("succeeded");
  });
});

describe("knowledge proposals", () => {
  const knowledgeConfig = { enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5, max_open_pull_requests: 1 };
  const withKnowledge = (artifacts: Record<string, string>) => {
    const result = succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "本文" } });
    return { ...result, artifacts: { ...result.artifacts, ...artifacts } };
  };
  const proposed = {
    knowledge_branch: "aidd/issue-7-knowledge",
    knowledge_files: JSON.stringify([{ path: "CLAUDE.md", added_lines: 3 }]),
    knowledge_summary: "lint の違いを足す @someone <!-- hidden -->",
  };

  class FakeKnowledge {
    readonly calls: string[] = [];
    readonly pullRequests: PullRequestInput[] = [];
    readonly comments: Array<{ url: string; body: string; key: string }> = [];
    constructor(private readonly options: { open?: number; publishError?: Error } = {}) {}
    async countOpenKnowledgePullRequests(): Promise<number> { this.calls.push("count"); return this.options.open ?? 0; }
    async publishKnowledgePullRequest(_task: TaskRef, input: PullRequestInput): Promise<string> {
      this.calls.push("publishKnowledge");
      if (this.options.publishError !== undefined) throw this.options.publishError;
      this.pullRequests.push(input);
      return "https://example.test/o/r/pull/2";
    }
    async commentOnPullRequest(_task: TaskRef, url: string, body: string, key: string): Promise<void> {
      this.calls.push("comment");
      this.comments.push({ url, body, key });
    }
  }

  function knowledgePorts(result: unknown, options: { host?: boolean; open?: number; publishError?: Error; repository?: Partial<typeof knowledgeConfig> } = {}) {
    const pullRequests = new FakeKnowledge(options);
    const ports = {
      ...makePorts(result),
      repositoryConfig: (_repository: string): RepositoryConfigResolution => ({
        ok: true, base_branch: "develop", limits: { max_usd: 4, max_wall_clock_seconds: 600, max_attempts: 2 }, blob_sha: "b",
        knowledge: { ...knowledgeConfig, ...options.repository },
      }),
      knowledge: { enabled: options.host ?? true, pullRequests },
    };
    return { ports, pullRequests };
  }

  it("pins enabled knowledge settings into the request when the repository and host enable it and the cap is not reached", async () => {
    const { ports } = knowledgePorts(withKnowledge({}));
    await tick(new Controller(ports));
    expect(ports.artifacts.requests[0]?.knowledge).toEqual({ enabled: true, paths: ["CLAUDE.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5 });
  });

  it.each([
    ["the host disables it", { host: false }],
    ["the repository disables it", { repository: { enabled: false } }],
    ["the open knowledge pull requests reach the cap", { open: 1 }],
  ])("pins knowledge disabled when %s", async (_name, options) => {
    const { ports } = knowledgePorts(withKnowledge({}), options);
    await tick(new Controller(ports));
    expect(ports.artifacts.requests[0]?.knowledge).toMatchObject({ enabled: false, paths: ["CLAUDE.md"] });
  });

  it("opens the knowledge pull request after the work pull request and before done, with the fixed body", async () => {
    const { ports, pullRequests } = knowledgePorts(withKnowledge(proposed));
    await tick(new Controller(ports));
    expect(ports.issue.calls).toEqual(["markRunning", "publishPullRequest", "markDone"]);
    expect(pullRequests.calls).toEqual(["count", "publishKnowledge"]);
    const input = pullRequests.pullRequests[0]!;
    expect(input).toMatchObject({ branch: "aidd/issue-7-knowledge", base: "develop", title: "知見: #7", idempotency_key: "run-1:knowledge" });
    expect(input.body.startsWith("この PR は次の run から読まれる指示を変えます。自動ではマージされません。")).toBe(true);
    expect(input.body).toContain("- 作業の PR: https://example.test/o/r/pull/1");
    expect(input.body).toContain("`CLAUDE.md` (+3 行)");
    expect(input.body).toContain("> lint の違いを足す @\u200bsomeone &lt;!-- hidden -->");
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "succeeded", knowledge_pull_request: { url: "https://example.test/o/r/pull/2" } });
  });

  it("cuts the summary to 2000 characters", async () => {
    const { ports, pullRequests } = knowledgePorts(withKnowledge({ ...proposed, knowledge_summary: "あ".repeat(2500) }));
    await tick(new Controller(ports));
    expect(pullRequests.pullRequests[0]!.body).toContain(`> ${"あ".repeat(2000)}`);
    expect(pullRequests.pullRequests[0]!.body).not.toContain("あ".repeat(2001));
  });

  it("tells the work pull request once when the knowledge pull request fails, and still succeeds", async () => {
    const { ports, pullRequests } = knowledgePorts(withKnowledge(proposed), { publishError: new Error("422") });
    await tick(new Controller(ports));
    expect(pullRequests.comments).toEqual([{ url: "https://example.test/o/r/pull/1", body: expect.stringContaining("aidd/issue-7-knowledge"), key: "run-1:knowledge-failed" }]);
    expect(ports.store.records.get("run-1")).toMatchObject({ state: "succeeded", knowledge_pull_request: { error: expect.stringContaining("422") } });
  });

  it("opens no knowledge pull request for another branch name or a request with knowledge disabled, and reports missing files", async () => {
    for (const [artifacts, options] of [
      [{ ...proposed, knowledge_branch: "aidd/other" }, {}],
      [proposed, { open: 1 }],
    ] as const) {
      const { ports, pullRequests } = knowledgePorts(withKnowledge(artifacts), options);
      await tick(new Controller(ports));
      expect(pullRequests.calls).not.toContain("publishKnowledge");
      expect(ports.store.records.get("run-1")?.state).toBe("succeeded");
    }
    const { ports, pullRequests } = knowledgePorts(withKnowledge({ knowledge_branch: "aidd/issue-7-knowledge" }));
    await tick(new Controller(ports));
    expect(pullRequests.calls).toEqual(["count", "comment"]);
  });

  it("does not open the knowledge pull request under an emergency stop", async () => {
    const { ports, pullRequests } = knowledgePorts(withKnowledge(proposed));
    const stop = { on: false };
    const issue = ports.issue;
    const publish = issue.publishPullRequest.bind(issue);
    // The stop lands right after the work pull request is opened.
    issue.publishPullRequest = async (taskRef: TaskRef, input: PullRequestInput) => {
      const url = await publish(taskRef, input);
      stop.on = true;
      return url;
    };
    await tick(new Controller({ ...ports, emergencyStop: async () => (stop.on ? "operator stop" : undefined) }));
    expect(pullRequests.calls).not.toContain("publishKnowledge");
    expect(ports.store.records.get("run-1")?.state).toBe("blocked");
  });

  it("adds the fixed notice to a work pull request that changes knowledge files", async () => {
    const { ports } = knowledgePorts(withKnowledge({ knowledge_paths_touched: JSON.stringify(["CLAUDE.md", "docs/a.md"]) }), { host: false });
    await tick(new Controller(ports));
    expect(ports.issue.pullRequests[0]!.body).toContain("この PR は知識ファイル (`CLAUDE.md`, `docs/a.md`) を変更しています。次の run からの指示が変わります");
    const { ports: plain } = knowledgePorts(withKnowledge({ knowledge_paths_touched: JSON.stringify([".claude/x.md", "src/a.ts"]) }));
    await tick(new Controller(plain));
    expect(plain.issue.pullRequests[0]!.body).not.toContain("知識ファイル");
  });
});
