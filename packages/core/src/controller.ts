import { createHash, randomUUID } from "node:crypto";
import { knowledgeBranchFor, validateRunResult, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import { budgetCapReachedEvent, RecordBudgetLedger, type HostBudgets } from "./budget.js";
import { isPermanentFailure, MAX_TRANSIENT_FAILURES } from "./failure.js";
import type { IssueSource, KnowledgePullRequestSource, RunArtifacts, RunnerLauncher, SplitMessages, SplitTrigger, TaskRef } from "./ports.js";
import { BLOCK_REASONS, type BlockReasonCode, type NotificationEvent, type Notifier } from "./notifications.js";
import {
  knowledgeFailureComment,
  knowledgeFileChanges,
  knowledgeFileNotice,
  knowledgePullRequestBody,
  knowledgePullRequestTitle,
} from "./knowledge-pull-request.js";
import { REPOSITORY_CONFIG_PATH, type RepositoryConfigResolution, type RepositoryKnowledge, type ResolvedRepositoryConfig } from "./repository-config.js";
import type { ModelDataPolicy, RunRecord, RunStore, WorkflowRef } from "./run-record.js";
import { transition } from "./state.js";
import { verificationSection } from "./verification-section.js";

const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 15 * 60_000;
/** PR base for requests written before base_branch existed. */
export const LEGACY_PULL_REQUEST_BASE = "main";
/**
 * The controller's own check of a split proposal's document path: it reaches the PR body and the
 * /aidd:issue-split command a human copies, so it is limited to these characters. Where the document lives
 * (docs/design/) is the workflow pack's convention and is not checked here.
 */
const SPLIT_DOC_PATH_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,199}\.md$/;
const SIZE_CONFLICT_MESSAGE = "Issue has conflicting size labels (aidd:size-*). Keep exactly one size label, then requeue.";

export interface ControllerDependencies {
  issue: IssueSource;
  runner: RunnerLauncher;
  store: RunStore;
  artifacts: RunArtifacts;
  workflow: WorkflowRef;
  runnerImageDigest: string;
  proxyImageDigest?: string;
  adapterVersions: Record<string, string>;
  limits: RunRequest["limits"];
  /**
   * The repository's resolved `.aidd/autopilot.json`, loaded once per tick by the dispatch gate. Production
   * always provides it. Without it, runs use `limits` and carry no base branch (the behavior before base_branch existed).
   */
  repositoryConfig?: (repository: string) => RepositoryConfigResolution;
  workspace: (task: TaskRef, runId: string) => RunRequest["workspace"];
  /** Returns the approval for a repository's model data, or undefined when dispatch must be refused. */
  modelDataPolicy: (repository: string) => ModelDataPolicy | undefined;
  splitMessages: SplitMessages;
  /**
   * The block message of the active emergency stop, or undefined. Checked right before a runner is
   * launched, before a pull request is published, and before a run is marked done, so a stop that
   * arrives at any point ends the run as blocked instead of publishing it.
   */
  emergencyStop?: () => Promise<string | undefined>;
  /**
   * Knowledge proposals (Issue #30). Absent or with `enabled` false (the host's `knowledge_proposals`), no run
   * proposes knowledge, although a repository's `knowledge.paths` still mark work pull requests that change them.
   */
  knowledge?: { enabled: boolean; pullRequests: KnowledgePullRequestSource };
  /**
   * The host's period caps. A new Issue run is dispatched only when it fits every cap that applies, and its
   * budget is lowered to what the period has left. Absent: no host caps; a repository's own declared caps still apply.
   */
  budgets?: HostBudgets;
  /**
   * Told about needs-info, blocks, and created pull requests. Each event is sent after GitHub accepted the
   * change and before the transition is saved, so a transition repeated after a crash repeats the same event
   * id. A notifier failure never stops or changes the transition.
   */
  notifier?: Notifier;
  createRunId?: () => string;
  now?: () => Date;
}

export interface DispatchInput {
  /** Every readable RunRecord. */
  records: readonly RunRecord[];
  /** Run ids that a live worker owns right now. */
  owned: ReadonlySet<string>;
  /** Host bound on runs holding a slot at once. */
  maxConcurrentRuns: number;
}

export class Controller {
  private readonly createRunId: () => string;
  private readonly now: () => Date;

  constructor(private readonly dependencies: ControllerDependencies) {
    this.createRunId = dependencies.createRunId ?? randomUUID;
    this.now = dependencies.now ?? (() => new Date());
  }

  /**
   * Chooses what to start now and records it, without starting a container. Due retry_wait runs come first
   * (earliest `next_attempt_at` first), then answered needs-info Issues, then queued Issues in the order the
   * source lists them (oldest first). A run holds a slot while it is queued, starting, running, or collecting,
   * or while a live worker owns it. An Issue that still has an unfinished run is never dispatched again.
   *
   * Returns the run ids to hand to workers. A retry_wait run is returned unchanged: its worker relaunches it.
   * An Issue gets a new RunRecord in the `queued` state. The caller serializes calls (the tick lock), so two
   * dispatches never decide from the same records.
   */
  async dispatch(input: DispatchInput): Promise<string[]> {
    await this.blockSizeConflicts();
    const ledger = this.budgetLedger(input.records);
    const emitted = new Set<string>();
    const dispatched: string[] = [];
    const activeByRepository = new Map<string, number>();
    let free = input.maxConcurrentRuns;
    const unfinishedIssues = new Set<string>();
    for (const record of input.records) {
      const task = record.request?.task;
      if (task !== undefined && !isTerminalState(record.state)) unfinishedIssues.add(issueKey(task));
      if (!holdsSlot(record, input.owned)) continue;
      free -= 1;
      if (task !== undefined) activeByRepository.set(task.repository, (activeByRepository.get(task.repository) ?? 0) + 1);
    }
    const fits = (repository: string): boolean => (activeByRepository.get(repository) ?? 0) < this.repositoryBound(repository);
    const take = (repository: string): void => {
      free -= 1;
      activeByRepository.set(repository, (activeByRepository.get(repository) ?? 0) + 1);
    };

    const now = this.now().getTime();
    const dueRetries = input.records
      .filter((record) => record.state === "retry_wait" && record.request !== undefined && !input.owned.has(record.run_id)
        && (record.next_attempt_at === undefined || Date.parse(record.next_attempt_at) <= now))
      .sort((first, second) => (first.next_attempt_at ?? first.state_changed_at).localeCompare(second.next_attempt_at ?? second.state_changed_at));
    // A retry spends from the task budget its run reserved at dispatch, so a period cap never holds it.
    for (const record of dueRetries) {
      if (free <= 0) return dispatched;
      const repository = record.request!.task.repository;
      if (!fits(repository)) continue;
      take(repository);
      dispatched.push(record.run_id);
    }

    for (const resumed of [true, false]) {
      if (free <= 0) return dispatched;
      const tasks = resumed ? await this.dependencies.issue.listResumable() : await this.dependencies.issue.listQueued();
      for (const task of tasks) {
        if (free <= 0) return dispatched;
        if (unfinishedIssues.has(issueKey(task)) || !fits(task.repository)) continue;
        const runId = await this.dispatchIssue(task, resumed, ledger, emitted);
        if (runId === undefined) continue;
        unfinishedIssues.add(issueKey(task));
        take(task.repository);
        dispatched.push(runId);
      }
    }
    return dispatched;
  }

  /**
   * Runs one run as far as it goes, for the worker that owns it. A queued run is launched, a retry_wait run is
   * retried, and any other run is reconciled (this is how a run whose worker died is adopted).
   */
  async advance(runId: string): Promise<void> {
    const record = await this.dependencies.store.load(runId);
    if (record === undefined || record.request === undefined) throw new Error(`Run record not found: ${runId}`);
    if (record.state === "retry_wait") {
      await this.retry(runId);
      return;
    }
    // Another worker or a stop finished this run before this worker took its lock. Nothing is left to do.
    if (isTerminalState(record.state) && record.runner_cleanup_completed !== false && record.pending_notice === undefined) return;
    if (record.state !== "queued" || record.pending_notice !== undefined) {
      await this.reconcile(runId);
      return;
    }
    // Starting is durable before the request file or any container exists. A worker that dies after this
    // point leaves a starting run, which reconcile blocks: whether a container started is then unknown.
    const starting: RunRecord = transition(record, { type: "launch_requested" }, this.now());
    await this.dependencies.store.save(starting);
    const requestPath = await this.dependencies.artifacts.writeRequest(record.request);
    await this.launch(record.request.task, starting, requestPath, true);
  }

  private repositoryBound(repository: string): number {
    const resolution = this.dependencies.repositoryConfig?.(repository);
    return resolution?.ok === true && resolution.max_concurrent_runs !== undefined ? resolution.max_concurrent_runs : Number.POSITIVE_INFINITY;
  }

  /**
   * Built even when the host sets no caps: a repository may declare its own caps in its config file, and those
   * must hold too. With no cap anywhere, every check allows the full request.
   */
  private budgetLedger(records: readonly RunRecord[]): RecordBudgetLedger {
    const budgets = this.dependencies.budgets ?? { per_repository: {} };
    return new RecordBudgetLedger({
      global: budgets,
      // The repository's resolved (possibly narrowed) caps; the host's when its config is not resolved. An invalid config blocks the Issue first.
      repository: (repository) => {
        const resolution = this.dependencies.repositoryConfig?.(repository);
        return resolution?.ok === true ? resolution.budgets ?? {} : budgets.per_repository[repository] ?? {};
      },
    }, records);
  }

  /**
   * Records one Issue as dispatched, blocks it, or holds it for a period cap. Returns the new run id, or
   * undefined when the Issue was blocked or held. A held Issue is not read or changed: it stays queued (or
   * answered needs-info), and a later tick dispatches it once the period has room again.
   */
  private async dispatchIssue(
    task: TaskRef,
    resumed: boolean,
    ledger: RecordBudgetLedger,
    emitted: Set<string>,
  ): Promise<string | undefined> {
    const policy = this.dependencies.modelDataPolicy(task.repository);
    if (policy === undefined) throw new Error(`Dispatch refused: no model data policy for ${task.repository}`);
    const repositoryConfig = this.dependencies.repositoryConfig?.(task.repository);
    if (repositoryConfig !== undefined && !repositoryConfig.ok) {
      // Errors quote repository text: keep it in a code fence so it cannot mention users or render links.
      const errorText = repositoryConfig.errors.map((error) => error.replace(/`{3,}/g, "`")).join("\n");
      const errorDigest = createHash("sha256").update(errorText).digest("hex").slice(0, 12);
      await this.blockIssue(
        task,
        `Repository configuration ${REPOSITORY_CONFIG_PATH} on the default branch is invalid. Fix it on the default branch, then requeue.\n\n\`\`\`text\n${errorText}\n\`\`\``,
        `repository-config:${task.repository}:${task.issue_number}:${repositoryConfig.blob_sha ?? "none"}:${errorDigest}`,
        "repository_config_invalid",
      );
      return undefined;
    }
    const requested = repositoryConfig?.limits ?? this.dependencies.limits;
    const now = this.now();
    const decision = await ledger.check({ repository: task.repository, origin: { kind: "issue" }, requested_usd: requested.max_usd, now });
    if (!decision.allowed) {
      for (const cap of decision.reached) {
        const event = budgetCapReachedEvent(cap, now);
        if (emitted.has(event.id)) continue;
        emitted.add(event.id);
        await this.notify(event);
      }
      return undefined;
    }
    const limits = { ...requested, max_usd: decision.max_usd };
    const context = await this.dependencies.issue.fetchContext(task);
    if (resumed) {
      if (await this.dependencies.issue.questionRoundCount(task) >= 2) {
        await this.blockIssue(
          task,
          "Question round limit exhausted; clarify the requirements before requeueing",
          `question-limit:${task.repository}:${task.issue_number}`,
          "question_limit",
        );
        return undefined;
      }
      await this.dependencies.issue.markQueued(task);
    }
    const queued = await this.recordQueued(task, context, policy, repositoryConfig, limits);
    ledger.add(queued);
    return queued.run_id;
  }

  /**
   * Blocks queued Issues with conflicting size labels, so the next listing no longer returns them.
   * The block goes through this controller's IssueSource, so a shadow source records it without
   * writing. A refused block leaves the Issue queued for the next tick, and the others still run now.
   */
  private async blockSizeConflicts(): Promise<void> {
    for (const conflict of await this.dependencies.issue.listSizeConflicts()) {
      try {
        await this.blockIssue(
          conflict,
          SIZE_CONFLICT_MESSAGE,
          `size-conflict:${conflict.repository}:${conflict.issue_number}`,
          "size_conflict",
        );
      } catch {
        // Intentionally silent: the Issue stays queued and the next tick retries it.
      }
    }
  }

  /** Blocks an Issue that has no run, then notifies it under the block's own idempotency key. */
  private async blockIssue(task: TaskRef, message: string, idempotencyKey: string, code: BlockReasonCode): Promise<void> {
    await this.dependencies.issue.markBlocked(task, message, idempotencyKey);
    await this.notify({
      type: "blocked",
      id: `issue:${idempotencyKey}`,
      occurred_at: this.now().toISOString(),
      ...notificationIssue(task),
      reason_code: code,
      reason: BLOCK_REASONS[code],
    });
  }

  /** Best effort: a notifier that throws is ignored, so a transition never depends on the notification. */
  private async notify(event: NotificationEvent): Promise<void> {
    try {
      await this.dependencies.notifier?.notify(event);
    } catch {
      // Intentionally ignored: the adapter records its own failures; the run transition must go on.
    }
  }

  private async notifyRunBlocked(record: RunRecord, task: TaskRef, code: BlockReasonCode): Promise<void> {
    await this.notify({
      type: "blocked",
      id: `${record.run_id}:blocked`,
      occurred_at: this.now().toISOString(),
      ...notificationIssue(task),
      run_id: record.run_id,
      reason_code: code,
      reason: BLOCK_REASONS[code],
    });
  }

  /**
   * Ends one run as blocked for an emergency stop. Its runner is cleaned up first, so no stage is
   * still running when the block is recorded, and the run never reaches publication. A run that
   * already finished is left as it is. Repeating the call resumes from the persisted record.
   */
  async stopRun(runId: string, reason: string): Promise<void> {
    const loaded = await this.dependencies.store.load(runId);
    if (loaded === undefined || loaded.request === undefined) throw new Error(`Run record not found: ${runId}`);
    if (loaded.pending_notice !== undefined) {
      await this.deliverBlock(loaded);
      return;
    }
    if (isTerminalState(loaded.state)) {
      if (loaded.runner_cleanup_completed === false) await this.cleanupRunner(loaded);
      return;
    }
    // The intent is durable before any container is touched. The in-flight collect fails once its
    // containers are removed, and that failure must find the stop's notice here, not block the run
    // with its own message first.
    const intent: RunRecord = { ...loaded, pending_notice: { kind: "blocked", message: reason, code: "emergency_stop", origin: "emergency_stop" } };
    await this.dependencies.store.save(intent);
    await this.deliverBlock(intent);
  }

  private async activeStop(): Promise<string | undefined> {
    return this.dependencies.emergencyStop === undefined ? undefined : this.dependencies.emergencyStop();
  }

  async retry(runId: string): Promise<void> {
    const record = await this.dependencies.store.load(runId);
    if (record === undefined || record.request === undefined) throw new Error(`Run record not found: ${runId}`);
    if (record.state !== "retry_wait") throw new Error(`Cannot retry run in state ${record.state}`);
    if (record.pending_notice !== undefined) {
      await this.deliverBlock(record);
      return;
    }
    const taskLimits = record.task_limits ?? record.request.limits;
    if (record.attempt >= taskLimits.max_attempts) {
      await this.blockWithNotice(record, retryExhaustedMessage(record), "retry_exhausted");
      return;
    }
    if (record.next_attempt_at !== undefined && this.now().getTime() < Date.parse(record.next_attempt_at)) return;
    const consumedUsd = record.consumed_usd ?? 0;
    const remainingUsd = taskLimits.max_usd - consumedUsd;
    const startedAt = Date.parse(record.started_at ?? record.state_changed_at);
    const elapsedSeconds = Math.max(0, Math.floor((this.now().getTime() - startedAt) / 1000));
    const remainingSeconds = taskLimits.max_wall_clock_seconds - elapsedSeconds;
    if (remainingUsd <= 0 || remainingSeconds <= 0) {
      await this.blockWithNotice(record, "Task budget or wall-clock limit exhausted", "task_limit_exhausted");
      return;
    }
    const executionId = this.createRunId();
    if ((record.execution_ids ?? [record.request.run_id]).includes(executionId)) {
      throw new Error(`Retry execution id must be unique: ${executionId}`);
    }
    const retryRequest: RunRequest = {
      ...record.request,
      run_id: executionId,
      limits: {
        ...taskLimits,
        max_usd: remainingUsd,
        max_wall_clock_seconds: remainingSeconds,
        ...(taskLimits.max_usd_by_size === undefined
          ? {}
          : { max_usd_by_size: remainingBySize(taskLimits.max_usd_by_size, consumedUsd) }),
      },
      workspace: {
        ...this.dependencies.workspace(record.request.task, executionId),
        ...(record.request.workspace.base_branch === undefined ? {} : { base_branch: record.request.workspace.base_branch }),
      },
    };
    const requestPath = await this.dependencies.artifacts.writeRequest(retryRequest);
    const {
      result: _previousResult,
      pull_request_url: _previousPullRequestUrl,
      next_attempt_at: _previousAttemptAt,
      ...retrying
    } = transition(record, { type: "launch_requested" }, this.now());
    const starting: RunRecord = {
      ...retrying,
      request: retryRequest,
      execution_ids: [...(record.execution_ids ?? [record.request.run_id]), executionId],
      runner_cleanup_completed: false,
    };
    await this.dependencies.store.save(starting);
    await this.launch(record.request.task, starting, requestPath, false);
  }

  /**
   * The knowledge settings pinned into a new request. The run may propose only when the repository and the host both
   * enable it and the repository has fewer open aidd:knowledge pull requests than its limit.
   */
  private async requestKnowledge(repository: string, declared: RepositoryKnowledge): Promise<NonNullable<RunRequest["knowledge"]>> {
    const { max_open_pull_requests: maxOpen, ...settings } = declared;
    const host = this.dependencies.knowledge;
    const enabled = settings.enabled && host?.enabled === true
      && await host.pullRequests.countOpenKnowledgePullRequests(repository) < maxOpen;
    return { ...settings, enabled };
  }

  /**
   * Opens the knowledge pull request of a succeeded run after its work pull request (Issue #30). A failure is told on
   * the work pull request and never stops the run from succeeding. Returns undefined when a stop ended the run.
   */
  private async publishKnowledge(request: RunRequest, record: RunRecord, result: RunResult, workPullRequestUrl: string): Promise<RunRecord | undefined> {
    const knowledge = this.dependencies.knowledge;
    const branch = knowledgeBranchFor(request.workspace.branch);
    if (record.knowledge_pull_request !== undefined || knowledge === undefined || request.knowledge?.enabled !== true
      || result.artifacts.knowledge_branch !== branch) return record;
    const stopped = await this.activeStop();
    if (stopped !== undefined) {
      await this.stopRun(record.run_id, `${stopped}; pull request ${workPullRequestUrl} stays open`);
      return undefined;
    }
    const task = request.task;
    let outcome: NonNullable<RunRecord["knowledge_pull_request"]>;
    try {
      const files = knowledgeFileChanges(result.artifacts.knowledge_files);
      if (files === undefined) throw new Error("knowledge_files is missing or invalid");
      outcome = {
        url: await knowledge.pullRequests.publishKnowledgePullRequest(task, {
          branch,
          base: request.workspace.base_branch ?? LEGACY_PULL_REQUEST_BASE,
          title: knowledgePullRequestTitle(task.issue_number),
          body: knowledgePullRequestBody({
            issue_number: task.issue_number,
            work_pull_request_url: workPullRequestUrl,
            files,
            summary: result.artifacts.knowledge_summary,
          }),
          idempotency_key: `${record.run_id}:knowledge`,
        }),
      };
    } catch (error: unknown) {
      await knowledge.pullRequests.commentOnPullRequest(task, workPullRequestUrl, knowledgeFailureComment(branch), `${record.run_id}:knowledge-failed`);
      outcome = { error: errorMessage("Knowledge pull request was not opened", error) };
    }
    const updated: RunRecord = { ...record, knowledge_pull_request: outcome };
    await this.dependencies.store.save(updated);
    return updated;
  }

  /** Saves the dispatched run as `queued`. Nothing is started until its worker advances it. */
  private async recordQueued(
    task: TaskRef,
    context: RunRequest["issue_context"],
    modelDataPolicy: ModelDataPolicy,
    repositoryConfig: ResolvedRepositoryConfig | undefined,
    limits: RunRequest["limits"],
  ): Promise<RunRecord> {
    const runId = this.createRunId();
    const startedAt = this.now().toISOString();
    const workspace = this.dependencies.workspace(task, runId);
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task,
      issue_context: context,
      workflow: this.dependencies.workflow,
      limits,
      workspace: repositoryConfig === undefined ? workspace : { ...workspace, base_branch: repositoryConfig.base_branch },
      ...(repositoryConfig?.setup === undefined ? {} : { setup: repositoryConfig.setup }),
      ...(repositoryConfig?.knowledge === undefined ? {} : { knowledge: await this.requestKnowledge(task.repository, repositoryConfig.knowledge) }),
      ...(repositoryConfig?.verify === undefined ? {} : { verify: repositoryConfig.verify }),
    };
    const queued: RunRecord = {
      run_id: runId,
      state: "queued",
      state_changed_at: startedAt,
      attempt: 0,
      workflow: this.dependencies.workflow,
      runner_image_digest: this.dependencies.runnerImageDigest,
      ...(this.dependencies.proxyImageDigest === undefined ? {} : { proxy_image_digest: this.dependencies.proxyImageDigest }),
      adapter_versions: this.dependencies.adapterVersions,
      request,
      execution_ids: [runId],
      started_at: startedAt,
      task_limits: limits,
      consumed_usd: 0,
      runner_cleanup_completed: false,
      model_data_policy: modelDataPolicy,
      ...(repositoryConfig === undefined
        ? {}
        : { repository_config: { blob_sha: repositoryConfig.blob_sha, base_branch: repositoryConfig.base_branch } }),
    };
    await this.dependencies.store.save(queued);
    return queued;
  }

  private async launch(task: TaskRef, starting: RunRecord, requestPath: string, markRunning: boolean): Promise<void> {
    // The last check before a container can start. A stop that landed after the tick's own gate ends the run here.
    const stopped = await this.activeStop();
    if (stopped !== undefined) {
      await this.stopRun(starting.run_id, stopped);
      return;
    }
    if (markRunning) await this.dependencies.issue.markRunning(task);

    let launched;
    try {
      launched = await this.dependencies.runner.launch(requestPath);
    } catch (error: unknown) {
      await this.blockWithNotice(starting, errorMessage("Runner launch failed", error), "launch_failed");
      return;
    }
    if (launched.run_id !== (starting.request?.run_id ?? starting.run_id)) {
      await this.blockWithNotice(starting, `Runner launched unexpected run_id ${launched.run_id}`, "launch_failed");
      return;
    }
    const running: RunRecord = {
      ...transition(starting, { type: "runner_started" }, this.now()),
      ...(launched.base_sha === undefined ? {} : { base_sha: launched.base_sha }),
    };
    try {
      await this.dependencies.store.save(running);
    } catch (error: unknown) {
      try {
        await this.dependencies.runner.cleanup({ run_id: starting.request?.run_id ?? starting.run_id });
      } catch {
        // The persisted starting record retains its cleanup-pending marker for recovery.
      }
      throw error;
    }
    await this.reconcile(starting.run_id);
  }

  /**
   * Advances one run. A permanent failure ends that run as blocked; a transient failure is counted
   * in the record and rethrown so the caller can report it. Other runs are never affected.
   */
  async reconcile(runId: string): Promise<void> {
    const loaded = await this.dependencies.store.load(runId);
    if (loaded === undefined || loaded.request === undefined) {
      throw new Error(`Run record not found: ${runId}`);
    }
    try {
      await this.reconcileRecord(loaded);
    } catch (error: unknown) {
      await this.recordReconcileFailure(runId, error);
    }
  }

  private async recordReconcileFailure(runId: string, error: unknown): Promise<void> {
    const current = await this.dependencies.store.load(runId);
    if (current === undefined || current.request === undefined) throw error;
    const counted: RunRecord = { ...current, transient_failures: (current.transient_failures ?? 0) + 1 };
    if (isTerminalState(current.state)) {
      await this.dependencies.store.save(counted);
      throw error;
    }
    // An emergency stop owns the block of this run, so the failure it caused is recorded but not reported.
    if (current.pending_notice?.origin === "emergency_stop") {
      await this.dependencies.store.save(counted);
      throw error;
    }
    // A failure while a stop is in force is the stop's doing (its containers were removed). The run ends with the stop's reason.
    const stopped = await this.activeStop();
    if (stopped !== undefined) {
      await this.dependencies.store.save(counted);
      await this.stopRun(runId, stopped);
      return;
    }
    if (isPermanentFailure(error)) {
      await this.blockWithNotice(counted, errorMessage("Run cannot continue", error), "reconcile_failed");
      return;
    }
    if (counted.transient_failures! >= MAX_TRANSIENT_FAILURES) {
      await this.blockWithNotice(counted, errorMessage(`Run failed ${counted.transient_failures} times during reconciliation`, error), "reconcile_failed");
      return;
    }
    await this.dependencies.store.save(counted);
    throw error;
  }

  private async reconcileRecord(loaded: RunRecord): Promise<void> {
    const request = loaded.request;
    if (request === undefined) throw new Error(`Run request not found: ${loaded.run_id}`);

    if (loaded.pending_notice !== undefined) {
      await this.deliverBlock(loaded);
      return;
    }

    if (loaded.state === "starting") {
      await this.blockWithNotice(loaded, "Runner launch was not durably recorded", "launch_failed");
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
      try {
        await this.dependencies.runner.collect({ run_id: request.run_id });
      } catch (error: unknown) {
        if (!isUnreadableResultError(error)) throw error;
        await this.blockWithNotice(record, errorMessage("Runner result is unreadable", error), "invalid_result");
        return;
      }
        // An emergency stop may have ended this run while collect was waiting. Its result must not publish.
      const stopped = await this.activeStop();
      if (stopped !== undefined) {
        await this.stopRun(loaded.run_id, stopped);
        return;
      }
      const latest = await this.dependencies.store.load(loaded.run_id);
      if (latest !== undefined && (isTerminalState(latest.state) || latest.pending_notice?.origin === "emergency_stop")) return;
      let untrusted: unknown;
      try {
        untrusted = await this.dependencies.artifacts.readResult(request.run_id);
      } catch (error: unknown) {
        await this.blockWithNotice(record, errorMessage("Runner artifact authentication failed", error), "invalid_result");
        return;
      }
      const validation = validateRunResult(untrusted);
      if (!validation.ok) {
        await this.blockWithNotice(record, `Invalid run result: ${validation.errors.join(", ")}`, "invalid_result");
        return;
      }
      if (validation.value.run_id !== request.run_id) {
        await this.blockWithNotice(record, `Invalid run result: expected run_id ${request.run_id}`, "invalid_result");
        return;
      }
      const resultCost = resultCostUsd(validation.value);
      if (isRetryableFailure(validation.value)
        && resultCost === undefined) {
        await this.blockWithNotice(record, "Invalid retryable result: total_cost is required", "invalid_result");
        return;
      }

      result = validation.value;
      record = {
        ...record,
        result,
        consumed_usd: (record.consumed_usd ?? 0) + (resultCost ?? 0),
        ...(result.egress_denied_count === undefined ? {} : { egress_denied_count: result.egress_denied_count }),
        runner_cleanup_completed: false,
      };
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
    // A stopped run is never published, whatever its result says. The stop's block is the only outcome left.
    const stoppedBeforePublish = await this.activeStop();
    if (stoppedBeforePublish !== undefined) {
      await this.stopRun(record.run_id, stoppedBeforePublish);
      return;
    }
    if (result.status === "succeeded") {
      let branch: string;
      let title: string;
      let body: string;
      try {
        branch = requiredArtifact(result, "branch");
        title = requiredArtifact(result, "pr_title");
        body = requiredArtifact(result, "pr_body");
      } catch (error: unknown) {
        await this.blockWithNotice(record, errorMessage("Invalid run result", error), "invalid_result");
        return;
      }
      if (branch !== request.workspace.branch) {
        await this.blockWithNotice(record, "Run result branch does not match the requested workspace branch", "invalid_result");
        return;
      }
      const verification = verificationSection(request.verify, result.artifacts.harness_verification);
      if (!verification.ok) {
        // The publish stage has already pushed the branch, so the notice names it for the operator.
        await this.blockWithNotice(record, `Harness verification did not pass: ${verification.reason}; branch ${branch} was pushed and stays on the remote`, "verification_failed");
        return;
      }
      body = `${body}\n\n${verification.text}`;
      const notice = knowledgeFileNotice(result.artifacts.knowledge_paths_touched);
      if (notice !== undefined) body = `${body}\n\n${notice}`;
      let pullRequestUrl = record.pull_request_url;
      let withPullRequest = record;
      if (pullRequestUrl === undefined) {
        const stopped = await this.activeStop();
        if (stopped !== undefined) {
          await this.stopRun(record.run_id, stopped);
          return;
        }
        pullRequestUrl = await this.dependencies.issue.publishPullRequest(task, {
          branch,
          base: request.workspace.base_branch ?? LEGACY_PULL_REQUEST_BASE,
          title,
          body,
          idempotency_key: record.run_id,
        });
        await this.notify({
          type: "pull_request_created",
          id: `${record.run_id}:pull_request_created`,
          occurred_at: this.now().toISOString(),
          ...notificationIssue(task),
          run_id: record.run_id,
          pull_request_url: pullRequestUrl,
        });
        withPullRequest = { ...record, pull_request_url: pullRequestUrl };
        await this.dependencies.store.save(withPullRequest);
      }
      const withKnowledge = await this.publishKnowledge(request, withPullRequest, result, pullRequestUrl);
      if (withKnowledge === undefined) return;
      withPullRequest = withKnowledge;
      // A pull request opened before the stop stays open for the operator, who is told its URL. The issue is blocked.
      const stoppedBeforeDone = await this.activeStop();
      if (stoppedBeforeDone !== undefined) {
        await this.stopRun(record.run_id, `${stoppedBeforeDone}; pull request ${pullRequestUrl} stays open`);
        return;
      }
      await this.dependencies.issue.markDone(task, pullRequestUrl, record.run_id);
      await this.dependencies.store.save(transition(withPullRequest, {
        type: "result_received",
        status: "succeeded",
      }, this.now()));
      return;
    }

    if (result.status === "split_proposed") {
      await this.publishSplitProposal(request, record, result);
      return;
    }

    if (result.status === "needs_info") {
      let questions: string[];
      try {
        questions = parseQuestions(requiredArtifact(result, "questions"));
      } catch (error: unknown) {
        await this.blockWithNotice(record, errorMessage("Invalid run result", error), "invalid_result");
        return;
      }
      await this.dependencies.issue.markNeedsInfo(task, questions, record.run_id);
      await this.notify({
        type: "needs_info",
        id: `${record.run_id}:needs_info`,
        occurred_at: this.now().toISOString(),
        ...notificationIssue(task),
        run_id: record.run_id,
      });
      await this.dependencies.store.save(transition(record, {
        type: "result_received",
        status: "needs_info",
      }, this.now()));
      return;
    }

    if (isRetryableFailure(result)) {
      const retrying = transition(record, { type: "retryable_failure" }, this.now());
      await this.dependencies.store.save({
        ...retrying,
        next_attempt_at: new Date(this.now().getTime() + retryDelayMs(retrying.attempt)).toISOString(),
      });
      return;
    }

    const message = result.artifacts.message ?? `Runner finished with status ${result.status}`;
    await this.dependencies.issue.markBlocked(task, message, record.run_id);
    // The runner's message is model output; the notification carries only the code's fixed text.
    await this.notifyRunBlocked(record, task, result.status === "blocked" ? "workflow_blocked" : "workflow_failed");
    await this.dependencies.store.save(transition(record, {
      type: "result_received",
      status: result.status,
    }, this.now()));
  }

  /**
   * Opens the design-document pull request and tells the parent Issue how to split it. Each GitHub step is
   * idempotent (the saved PR URL, the run-keyed comment marker), so a reconcile after any partial failure
   * finishes without a second pull request or comment.
   */
  private async publishSplitProposal(request: RunRequest, record: RunRecord, result: RunResult): Promise<void> {
    const task: TaskRef = request.task;
    const proposal = splitProposal(result, request.workspace.branch);
    if (typeof proposal === "string") {
      // Only the failed check's name: the artifacts are model output and never reach the comment.
      await this.blockWithNotice(record, `Invalid split proposal: ${proposal}`, "invalid_result");
      return;
    }
    let pullRequestUrl = record.pull_request_url;
    let withPullRequest = record;
    if (pullRequestUrl === undefined) {
      const stopped = await this.activeStop();
      if (stopped !== undefined) {
        await this.stopRun(record.run_id, stopped);
        return;
      }
      const texts = this.dependencies.splitMessages.pullRequest({ issue_number: task.issue_number, doc_path: proposal.doc_path });
      pullRequestUrl = await this.dependencies.issue.publishPullRequest(task, {
        branch: proposal.branch,
        base: request.workspace.base_branch ?? LEGACY_PULL_REQUEST_BASE,
        title: texts.title,
        body: texts.body,
        idempotency_key: record.run_id,
      });
      withPullRequest = { ...record, pull_request_url: pullRequestUrl };
      await this.dependencies.store.save(withPullRequest);
    }
    const stoppedBeforeMark = await this.activeStop();
    if (stoppedBeforeMark !== undefined) {
      await this.stopRun(record.run_id, `${stoppedBeforeMark}; pull request ${pullRequestUrl} stays open`);
      return;
    }
    const comment = this.dependencies.splitMessages.comment({
      issue_number: task.issue_number,
      pull_request_url: pullRequestUrl,
      doc_path: proposal.doc_path,
      split_trigger: proposal.split_trigger,
    });
    await this.dependencies.issue.markSplitProposed(task, comment, record.run_id);
    await this.notify({
      type: "split_proposed",
      id: `${record.run_id}:split_proposed`,
      occurred_at: this.now().toISOString(),
      ...notificationIssue(task),
      run_id: record.run_id,
      pull_request_url: pullRequestUrl,
    });
    await this.dependencies.store.save(transition(withPullRequest, {
      type: "result_received",
      status: "split_proposed",
    }, this.now()));
  }

  /**
   * Persists the intent to block before calling GitHub, so a failed notice is retried by reconcile
   * instead of being lost, then delivers it.
   */
  private async blockWithNotice(record: RunRecord, message: string, code: BlockReasonCode): Promise<void> {
    const pending: RunRecord = { ...record, pending_notice: { kind: "blocked", message, code } };
    await this.dependencies.store.save(pending);
    await this.deliverBlock(pending);
  }

  /**
   * Marks the run terminal only after GitHub has the notice. A transient failure keeps the notice
   * pending and still releases the runner. A permanent failure ends the run and records why.
   */
  private async deliverBlock(record: RunRecord): Promise<void> {
    const notice = record.pending_notice;
    const request = record.request;
    if (notice === undefined || request === undefined) throw new Error(`No pending notice for run ${record.run_id}`);
    // An emergency stop removes the runner before GitHub hears about the block. A failed cleanup throws
    // here, so no block is sent and the notice stays pending for the next attempt.
    if (notice.origin === "emergency_stop" && record.runner_cleanup_completed !== true) {
      record = await this.cleanupRunner(record);
    }
    let notificationError: string | undefined;
    try {
      await this.dependencies.issue.markBlocked(request.task, notice.message, record.run_id);
    } catch (error: unknown) {
      if (!isPermanentFailure(error)) {
        await this.releaseRunnerBestEffort(record);
        throw error;
      }
      notificationError = errorMessage("GitHub rejected the blocked notice", error);
    }
    await this.notifyRunBlocked(record, request.task, notice.code ?? (notice.origin === "emergency_stop" ? "emergency_stop" : "reconcile_failed"));
    const { pending_notice: _delivered, ...rest } = record;
    const terminal: RunRecord = {
      ...rest,
      state: "blocked",
      state_changed_at: this.now().toISOString(),
      block_reason: notice.message,
      ...(notificationError === undefined ? {} : { notification_error: notificationError }),
    };
    await this.dependencies.store.save(terminal);
    if (terminal.runner_cleanup_completed !== true) await this.cleanupRunner(terminal);
  }

  private async releaseRunnerBestEffort(record: RunRecord): Promise<void> {
    if (record.runner_cleanup_completed === true) return;
    try {
      await this.cleanupRunner(record);
    } catch {
      // The persisted record still marks cleanup pending, so reconcile retries it.
    }
  }

  private async cleanupRunner(record: RunRecord): Promise<RunRecord> {
    if (record.request === undefined) throw new Error(`Run request not found: ${record.run_id}`);
    await this.dependencies.runner.cleanup({ run_id: record.request.run_id });
    const cleaned = { ...record, runner_cleanup_completed: true };
    await this.dependencies.store.save(cleaned);
    return cleaned;
  }
}

/** The last retryable failure's message is the only cause the operator can see once retries stop. */
function retryExhaustedMessage(record: RunRecord): string {
  const cause = record.result?.artifacts.message;
  return cause === undefined || cause.length === 0 ? "Runner retry limit exhausted" : `Runner retry limit exhausted: ${cause}`;
}

/**
 * A size budget covers the whole task, like max_usd. A retry gets each one less what earlier executions
 * consumed, so the workflow's "size budget minus what this execution spent" counts the task's total spend.
 */
function remainingBySize(
  bySize: NonNullable<RunRequest["limits"]["max_usd_by_size"]>,
  consumedUsd: number,
): NonNullable<RunRequest["limits"]["max_usd_by_size"]> {
  return Object.fromEntries(Object.entries(bySize).map(([size, cap]) => [size, Math.max(0, cap - consumedUsd)]));
}

function requiredArtifact(result: RunResult, name: string): string {
  const value = result.artifacts[name];
  if (value === undefined || value.length === 0) throw new Error(`Missing result artifact: ${name}`);
  return value;
}

/** Returns the validated proposal, or the name of the first check it fails (missing artifacts first). */
function splitProposal(
  result: RunResult,
  requestedBranch: string,
): { branch: string; doc_path: string; split_trigger: SplitTrigger } | string {
  for (const name of ["branch", "doc_path", "split_trigger"]) {
    const value = result.artifacts[name];
    if (value === undefined || value.length === 0) return `missing ${name}`;
  }
  const { branch, doc_path: docPath, split_trigger: trigger } = result.artifacts as Record<string, string>;
  if (!SPLIT_DOC_PATH_PATTERN.test(docPath!) || docPath!.includes("..")) return "doc_path";
  if (branch !== requestedBranch) return "branch";
  if (trigger !== "review" && trigger !== "size_label") return "split_trigger";
  return { branch: branch!, doc_path: docPath!, split_trigger: trigger };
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

function notificationIssue(task: TaskRef): { repository: string; issue_number: number } {
  return { repository: task.repository, issue_number: task.issue_number };
}

function issueKey(task: TaskRef): string {
  return JSON.stringify([task.provider, task.repository, task.issue_number]);
}

/** Containers are in use, or about to be, for a run in these states, and for any run a worker owns. */
function holdsSlot(record: RunRecord, owned: ReadonlySet<string>): boolean {
  return record.state === "queued" || record.state === "starting" || record.state === "running" || record.state === "collecting"
    || owned.has(record.run_id);
}

function isTerminalState(state: RunRecord["state"]): boolean {
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed" || state === "split_proposed";
}

function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

function isUnreadableResultError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Runner exited without a readable result");
}

function resultCostUsd(result: RunResult): number | undefined {
  const raw = result.artifacts.total_cost;
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isRetryableFailure(result: RunResult): boolean {
  return result.status === "failed"
    && (result.artifacts.failure_kind === "retryable_model" || result.artifacts.failure_kind === "retryable_external");
}
