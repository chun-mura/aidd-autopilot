import { randomUUID } from "node:crypto";
import { validateRunResult, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import type { IssueSource, RunArtifacts, RunnerLauncher, TaskRef } from "./ports.js";
import type { RunRecord, RunStore, WorkflowRef } from "./run-record.js";
import { transition } from "./state.js";

export interface ControllerDependencies {
  issue: IssueSource;
  runner: RunnerLauncher;
  store: RunStore;
  artifacts: RunArtifacts;
  workflow: WorkflowRef;
  runnerImageDigest: string;
  adapterVersions: Record<string, string>;
  limits: RunRequest["limits"];
  workspace: (task: TaskRef, runId: string) => RunRequest["workspace"];
  createRunId?: () => string;
  now?: () => Date;
}

export class Controller {
  private readonly createRunId: () => string;
  private readonly now: () => Date;

  constructor(private readonly dependencies: ControllerDependencies) {
    this.createRunId = dependencies.createRunId ?? randomUUID;
    this.now = dependencies.now ?? (() => new Date());
  }

  async tick(): Promise<void> {
    const task = (await this.dependencies.issue.listQueued())[0];
    if (task === undefined) return;

    const context = await this.dependencies.issue.fetchContext(task);
    const runId = this.createRunId();
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task,
      issue_context: context,
      workflow: this.dependencies.workflow,
      limits: this.dependencies.limits,
      workspace: this.dependencies.workspace(task, runId),
    };
    const requestPath = await this.dependencies.artifacts.writeRequest(request);
    const starting: RunRecord = {
      run_id: runId,
      state: "starting",
      state_changed_at: this.now().toISOString(),
      attempt: 0,
      workflow: this.dependencies.workflow,
      runner_image_digest: this.dependencies.runnerImageDigest,
      adapter_versions: this.dependencies.adapterVersions,
      request,
      runner_cleanup_completed: false,
    };
    await this.dependencies.store.save(starting);
    await this.dependencies.issue.markRunning(task);

    let launched;
    try {
      launched = await this.dependencies.runner.launch(requestPath);
    } catch (error: unknown) {
      await this.blockStarting(task, starting, errorMessage("Runner launch failed", error));
      return;
    }
    if (launched.run_id !== runId) {
      await this.blockStarting(task, starting, `Runner launched unexpected run_id ${launched.run_id}`);
      return;
    }
    const running = transition(starting, { type: "runner_started" }, this.now());
    try {
      await this.dependencies.store.save(running);
    } catch (error: unknown) {
      try {
        await this.dependencies.runner.cleanup({ run_id: runId });
      } catch {
        // The persisted starting record retains its cleanup-pending marker for recovery.
      }
      throw error;
    }
    await this.reconcile(launched.run_id);
  }

  async reconcile(runId: string): Promise<void> {
    let loaded = await this.dependencies.store.load(runId);
    if (loaded === undefined || loaded.request === undefined) {
      throw new Error(`Run record not found: ${runId}`);
    }
    const request = loaded.request;

    if (loaded.state === "starting") {
      const cleaned = loaded.runner_cleanup_completed === true ? loaded : await this.cleanupRunner(loaded);
      await this.dependencies.issue.markBlocked(request.task, "Runner launch was not durably recorded", loaded.run_id);
      await this.dependencies.store.save(transition(cleaned, { type: "launch_recovery_failed" }, this.now()));
      return;
    }

    if (loaded.state !== "running" && loaded.state !== "collecting") {
      if (loaded.runner_cleanup_completed === false) await this.cleanupRunner(loaded);
      else throw new Error(`Cannot reconcile run in state ${loaded.state}`);
      return;
    }

    const collecting = loaded.state === "running"
      ? transition(loaded, { type: "collection_requested" }, this.now())
      : loaded;
    if (collecting.state !== "collecting") {
      throw new Error(`Cannot reconcile run in state ${collecting.state}`);
    }
    if (loaded.state === "running") await this.dependencies.store.save(collecting);

    let record = collecting;
    let result = record.result;
    if (result === undefined) {
      let untrusted: unknown;
      try {
        untrusted = await this.dependencies.runner.collect({ run_id: runId });
      } catch (error: unknown) {
        if (!isUnreadableResultError(error)) throw error;
        await this.blockCollectedResult(request.task, record, errorMessage("Runner result is unreadable", error));
        return;
      }
      const validation = validateRunResult(untrusted);
      if (!validation.ok) {
        await this.blockCollectedResult(request.task, record, `Invalid run result: ${validation.errors.join(", ")}`);
        return;
      }
      if (validation.value.run_id !== runId) {
        await this.blockCollectedResult(request.task, record, `Invalid run result: expected run_id ${runId}`);
        return;
      }

      result = validation.value;
      record = { ...record, result, runner_cleanup_completed: false };
      await this.dependencies.store.save(record);
    }

    if (record.runner_cleanup_completed !== true) {
      if (record.runner_cleanup_completed !== false) {
        record = { ...record, runner_cleanup_completed: false };
        await this.dependencies.store.save(record);
      }
      record = await this.cleanupRunner(record);
    }
    await this.publishResult(request, record, result);
  }

  private async publishResult(request: RunRequest, record: RunRecord, result: RunResult): Promise<void> {
    const task: TaskRef = request.task;
    if (result.status === "succeeded") {
      let branch: string;
      let title: string;
      let body: string;
      try {
        branch = requiredArtifact(result, "branch");
        title = requiredArtifact(result, "pr_title");
        body = requiredArtifact(result, "pr_body");
      } catch (error: unknown) {
        await this.blockCollecting(task, record, errorMessage("Invalid run result", error));
        return;
      }
      if (branch !== request.workspace.branch) {
        await this.blockCollecting(task, record, "Run result branch does not match the requested workspace branch");
        return;
      }
      let pullRequestUrl = record.pull_request_url;
      let withPullRequest = record;
      if (pullRequestUrl === undefined) {
        pullRequestUrl = await this.dependencies.issue.publishPullRequest(task, {
          branch,
          title,
          body,
          idempotency_key: record.run_id,
        });
        withPullRequest = { ...record, pull_request_url: pullRequestUrl };
        await this.dependencies.store.save(withPullRequest);
      }
      await this.dependencies.issue.markDone(task, pullRequestUrl, record.run_id);
      await this.dependencies.store.save(transition(withPullRequest, {
        type: "result_received",
        status: "succeeded",
      }, this.now()));
      return;
    }

    if (result.status === "needs_info") {
      let questions: string[];
      try {
        questions = parseQuestions(requiredArtifact(result, "questions"));
      } catch (error: unknown) {
        await this.blockCollecting(task, record, errorMessage("Invalid run result", error));
        return;
      }
      await this.dependencies.issue.markNeedsInfo(task, questions, record.run_id);
      await this.dependencies.store.save(transition(record, {
        type: "result_received",
        status: "needs_info",
      }, this.now()));
      return;
    }

    if (result.status === "failed" && result.artifacts.failure_kind === "retryable_model") {
      await this.dependencies.store.save(transition(record, { type: "retryable_failure" }, this.now()));
      return;
    }

    const message = result.artifacts.message ?? `Runner finished with status ${result.status}`;
    await this.dependencies.issue.markBlocked(task, message, record.run_id);
    await this.dependencies.store.save(transition(record, {
      type: "result_received",
      status: result.status,
    }, this.now()));
  }

  private async blockStarting(task: TaskRef, record: RunRecord, message: string): Promise<void> {
    const blocked: RunRecord = {
      ...record,
      state: "blocked",
      state_changed_at: this.now().toISOString(),
      runner_cleanup_completed: false,
    };
    await this.dependencies.store.save(blocked);
    try {
      await this.dependencies.issue.markBlocked(task, message, record.run_id);
    } finally {
      await this.cleanupRunner(blocked);
    }
  }

  private async blockCollecting(task: TaskRef, record: RunRecord, message: string): Promise<void> {
    await this.dependencies.issue.markBlocked(task, message, record.run_id);
    await this.dependencies.store.save(transition(record, {
      type: "result_received",
      status: "blocked",
    }, this.now()));
  }

  private async blockCollectedResult(task: TaskRef, record: RunRecord, message: string): Promise<void> {
    const blocked = {
      ...transition(record, { type: "result_received", status: "blocked" }, this.now()),
      runner_cleanup_completed: false,
    };
    await this.dependencies.store.save(blocked);
    try {
      await this.dependencies.issue.markBlocked(task, message, record.run_id);
    } finally {
      await this.cleanupRunner(blocked);
    }
  }

  private async cleanupRunner(record: RunRecord): Promise<RunRecord> {
    await this.dependencies.runner.cleanup({ run_id: record.run_id });
    const cleaned = { ...record, runner_cleanup_completed: true };
    await this.dependencies.store.save(cleaned);
    return cleaned;
  }
}

function requiredArtifact(result: RunResult, name: string): string {
  const value = result.artifacts[name];
  if (value === undefined || value.length === 0) throw new Error(`Missing result artifact: ${name}`);
  return value;
}

function parseQuestions(value: string): string[] {
  const questions: unknown = JSON.parse(value);
  if (!Array.isArray(questions) || questions.length === 0 || !questions.every((question) => typeof question === "string" && question.length > 0)) {
    throw new Error("Invalid result artifact: questions");
  }
  return questions;
}

function errorMessage(prefix: string, error: unknown): string {
  return error instanceof Error ? `${prefix}: ${error.message}` : prefix;
}

function isUnreadableResultError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Runner exited without a readable result");
}
