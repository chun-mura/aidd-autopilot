import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { RunRequest, RunResult } from "@aidd-autopilot/contracts";
import {
  Controller,
  type IssueContext,
  type IssueSource,
  type PullRequestInput,
  type RunArtifacts,
  type RunRecord,
  type RunStore,
  type RunnerLauncher,
  type TaskRef,
} from "@aidd-autopilot/core";
import { aiddSplitMessages } from "@aidd-autopilot/workflow-aidd";
import { describe, expect, it } from "vitest";

interface Fixture {
  result?: RunResult;
  runner_crash?: boolean;
  expected_issue_state: string;
  expected_run_state: RunRecord["state"];
}

describe("controller-to-runner fixtures", () => {
  it.each(["clear-s", "ambiguous-s", "design-blocked-m", "split-l", "runner-crash"])(
    "reaches the expected terminal result for %s",
    async (fixtureName) => {
      const system = await fixtureSystem(fixtureName);

      for (const runId of await system.controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 })) {
        await system.controller.advance(runId);
      }

      expect(system.issue.visibleState()).toBe(system.expectedIssueState);
      expect(system.runStore.latest()?.state).toBe(system.expectedRunState);
    },
  );
});

async function fixtureSystem(name: string) {
  const fixturePath = fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url));
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as Fixture;
  const issue = new FixtureIssue();
  const runStore = new FixtureRunStore();
  const controller = new Controller({
    issue,
    runner: new FixtureRunner(fixture),
    store: runStore,
    artifacts: new FixtureArtifacts(fixture.result),
    workflow: { id: "aidd", version: "1" },
    runnerImageDigest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    adapterVersions: { issue: "fixture-1", runner: "fixture-1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    workspace: (_task, runId) => ({ branch: "aidd/issue-1", artifact_dir: `/artifacts/${runId}` }),
    createRunId: () => "run-1",
    modelDataPolicy: () => ({ classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" }),
    splitMessages: aiddSplitMessages,
    now: () => new Date("2026-08-01T00:00:00.000Z"),
  });
  return {
    controller,
    issue,
    runStore,
    expectedIssueState: fixture.expected_issue_state,
    expectedRunState: fixture.expected_run_state,
  };
}

class FixtureIssue implements IssueSource {
  private state = "queued";
  private readonly task: TaskRef = { provider: "github", repository: "owner/repo", issue_number: 1 };
  visibleState(): string { return this.state; }
  async listQueued(): Promise<TaskRef[]> { return [this.task]; }
  async listSizeConflicts(): Promise<TaskRef[]> { return []; }
  async listResumable(): Promise<TaskRef[]> { return []; }
  async questionRoundCount(): Promise<number> { return 0; }
  async fetchContext(): Promise<IssueContext> { return { title: "fixture", body: "fixture", comments: [] }; }
  async markRunning(): Promise<void> { this.state = "running"; }
  async markQueued(): Promise<void> { this.state = "queued"; }
  async markNeedsInfo(): Promise<void> { this.state = "needs_info"; }
  async markBlocked(): Promise<void> { this.state = "blocked"; }
  async publishPullRequest(_task: TaskRef, _input: PullRequestInput): Promise<string> { return "https://example.test/pr/1"; }
  async markDone(): Promise<void> { this.state = "succeeded"; }
  async markSplitProposed(): Promise<void> { this.state = "split_proposed"; }
}

class FixtureRunStore implements RunStore {
  private readonly records = new Map<string, RunRecord>();
  async load(runId: string): Promise<RunRecord | undefined> { return this.records.get(runId); }
  async save(record: RunRecord): Promise<void> { this.records.set(record.run_id, structuredClone(record)); }
  latest(): RunRecord | undefined { return [...this.records.values()].at(-1); }
}

class FixtureArtifacts implements RunArtifacts {
  constructor(private readonly result: RunResult | undefined) {}
  async writeRequest(request: RunRequest): Promise<string> { return `/artifacts/${request.run_id}/request.json`; }
  async readResult(): Promise<unknown> { return this.result; }
  async writeResult(): Promise<void> {}
}

class FixtureRunner implements RunnerLauncher {
  constructor(private readonly fixture: Fixture) {}
  async launch(): Promise<{ run_id: string }> { return { run_id: "run-1" }; }
  async collect(): Promise<unknown> {
    if (this.fixture.runner_crash === true) throw new Error("Runner exited without a readable result: run-1");
    return this.fixture.result;
  }
  async cleanup(): Promise<void> {}
}
