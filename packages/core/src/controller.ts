import { createHash, randomUUID } from "node:crypto";
import { knowledgeBranchFor, validateRunResult, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import { budgetCapReachedEvent, budgetLedgerFor, type CapUsage, type HostBudgets, type RecordBudgetLedger, type RunOrigin } from "./budget.js";
import { isPermanentFailure, MAX_TRANSIENT_FAILURES, PermanentRunnerError } from "./failure.js";
import {
  ciFinding,
  ciSignature,
  ciStateOf,
  selectCiJobs,
  type CiFailure,
  type CiSource,
  type FailedCiJob,
  type FollowUpCiTrigger,
  type FollowUpFinding,
  CONFLICT_MESSAGE,
  committedUsd,
  decideFollowUp,
  followUpRecordsOf,
  haltKey,
  haltMessage,
  parseFollowUpDispositions,
  PullRequestHeadMovedError,
  pullRequestNumberOf,
  reconcileLedger,
  renderDisposition,
  replyKey,
  reviewCommentIdOf,
  type FollowUpDisposition,
  type FollowUpLedger,
  type FollowUpLedgerStore,
  type FollowUpPolicy,
  type PullRequestSnapshot,
  type PullRequestSource,
} from "./follow-up.js";
import type { IssueSource, KnowledgePullRequestSource, PullRequestLabeler, RunArtifacts, RunnerLauncher, SplitMessages, SplitTrigger, TaskRef } from "./ports.js";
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
import { reviewRiskOutcome } from "./review-risk.js";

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
   * Follow-up runs on autopilot pull requests. Absent (shadow mode, tests) means no ledger is written and no
   * pull request is followed up.
   */
  followUps?: {
    ledger: FollowUpLedgerStore;
    pullRequests: PullRequestSource;
    /** The host policy. A repository config that declares `follow_up` narrows it. */
    policy: FollowUpPolicy;
    /** Where a skipped ledger is reported. Defaults to stderr. */
    warn?: (message: string) => void;
    /** GitHub Actions on the pull request heads. Absent: CI failures start no follow-up. */
    ci?: CiSource;
  };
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
  /**
   * Applies the review risk label in a repository whose `review_risk.mode` is `label`. Required only there: a
   * run that needs a label without a labeler fails loudly instead of silently skipping it.
   */
  pullRequestLabeler?: PullRequestLabeler;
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
  /** One repository per unfinished automation fire: each holds a slot like a run does. */
  reservedSlots?: readonly string[];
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
   * (earliest `next_attempt_at` first), then answered needs-info Issues, then follow-ups on autopilot pull
   * requests, then queued Issues in the order the source lists them (oldest first). A run holds a slot while it is queued, starting, running, or collecting,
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
    for (const repository of input.reservedSlots ?? []) {
      free -= 1;
      activeByRepository.set(repository, (activeByRepository.get(repository) ?? 0) + 1);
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
      if (free <= 0) break;
      const repository = record.request!.task.repository;
      if (!fits(repository)) continue;
      take(repository);
      dispatched.push(record.run_id);
    }

    const dispatchIssues = async (resumed: boolean): Promise<void> => {
      const tasks = resumed ? await this.dependencies.issue.listResumable() : await this.dependencies.issue.listQueued();
      for (const task of tasks) {
        if (free <= 0) return;
        if (unfinishedIssues.has(issueKey(task)) || !fits(task.repository)) continue;
        const runId = await this.dispatchIssue(task, resumed, ledger, emitted);
        if (runId === undefined) continue;
        unfinishedIssues.add(issueKey(task));
        take(task.repository);
        dispatched.push(runId);
      }
    };
    if (free > 0) await dispatchIssues(true);
    // Ledgers are reconciled even when no slot is free, so a crash between a record and its ledger is repaired every tick.
    dispatched.push(...await this.dispatchFollowUps(input.records, { free: () => free, fits, take }, ledger, emitted));
    if (free > 0) await dispatchIssues(false);
    return dispatched;
  }

  /**
   * Polls the autopilot pull requests that have a ledger, in ledger order, and records a `queued` follow-up for each
   * one with a new trusted "changes requested" review, within the pull request's caps. One pull request has at most
   * one unfinished follow-up. The RunRecord is saved before the ledger, and every ledger is first brought up to date
   * from the RunRecords, so a crash in between never starts the same event twice.
   */
  private async dispatchFollowUps(
    records: readonly RunRecord[],
    slots: { free: () => number; fits: (repository: string) => boolean; take: (repository: string) => void },
    budgets: RecordBudgetLedger,
    emitted: Set<string>,
  ): Promise<string[]> {
    const followUps = this.dependencies.followUps;
    if (followUps === undefined) return [];
    const dispatched: string[] = [];
    let ledgers: FollowUpLedger[];
    try {
      ledgers = await followUps.ledger.list();
    } catch (error: unknown) {
      this.warnFollowUp(errorMessage("Follow-up ledgers could not be listed; no follow-up this tick", error));
      return [];
    }
    for (const stored of ledgers) {
      // A ledger of a repository this host does not serve (removed from config) is left unread and unchanged.
      if (this.dependencies.modelDataPolicy(stored.repository) === undefined) continue;
      // One pull request's failure never holds the others or the Issues dispatched after follow-ups.
      try {
        await this.followUpLedger(stored, records, slots, budgets, emitted, dispatched);
      } catch (error: unknown) {
        this.warnFollowUp(errorMessage(`Follow-up for ${stored.repository}#${stored.number} skipped this tick`, error));
      }
    }
    return dispatched;
  }

  /** Polls one ledger's pull request and records what it decides. A dispatched run id is pushed as soon as it is recorded. */
  private async followUpLedger(
    stored: FollowUpLedger,
    records: readonly RunRecord[],
    slots: { free: () => number; fits: (repository: string) => boolean; take: (repository: string) => void },
    budgets: RecordBudgetLedger,
    emitted: Set<string>,
    dispatched: string[],
  ): Promise<void> {
    const followUps = this.dependencies.followUps!;
    let ledger = reconcileLedger(stored, records);
    if (ledger !== stored) await followUps.ledger.save(ledger);
    if (ledger.closed !== undefined) return;
    const policy = this.followUpPolicy(ledger.repository);
    const now = this.now();
    const interval = (policy ?? followUps.policy).poll_interval_seconds;
    if (ledger.last_polled_at !== undefined && now.getTime() - Date.parse(ledger.last_polled_at) < interval * 1000) return;
    // A halted pull request starts nothing more, but it is still watched until it closes, so prune and status see it end.
    if (ledger.halted !== undefined) {
      const pullRequest = await followUps.pullRequests.readPullRequest(ledger.repository, ledger.number);
      const polled = now.toISOString();
      const open = pullRequest.state === "open" && !pullRequest.merged;
      await followUps.ledger.save({ ...ledger, ...(open ? {} : { closed: { at: polled } }), last_polled_at: polled });
      return;
    }
    if (followUpRecordsOf(ledger, records).some((record) => !isTerminalState(record.state) || record.pending_notice !== undefined)) return;
    if (policy === undefined) return;
    if (slots.free() <= 0 || !slots.fits(ledger.repository)) return;
    const pullRequest = await followUps.pullRequests.readPullRequest(ledger.repository, ledger.number);
    const reviews = pullRequest.state === "open" && policy.review
      ? await followUps.pullRequests.listChangesRequestedReviews(ledger.repository, ledger.number)
      : [];
    const ci = pullRequest.state === "open" && policy.ci && pullRequest.head.ref === ledger.branch
      ? await this.readCiFailure(ledger, pullRequest.head.sha, now)
      : undefined;
    const decision = decideFollowUp({
      ledger,
      pullRequest,
      reviews,
      policy,
      committedUsd: committedUsd(ledger, records),
      taskMaxUsd: this.taskLimits(ledger.repository).max_usd,
      ...(ci === undefined ? {} : { ci }),
    });
    const polled = now.toISOString();
    switch (decision.kind) {
      case "close":
        ledger = { ...ledger, closed: { at: polled }, last_polled_at: polled };
        break;
      case "wait":
        return;
      case "idle":
        ledger = { ...ledger, last_polled_at: polled };
        break;
      case "halt":
        ledger = await this.notifyOnce(ledger, haltKey(ledger, decision.reason), haltMessage(decision.reason, policy));
        ledger = { ...ledger, halted: { reason: decision.reason, at: polled }, last_polled_at: polled };
        break;
      case "conflict":
        ledger = { ...(await this.notifyOnce(ledger, decision.key, CONFLICT_MESSAGE)), last_polled_at: polled };
        break;
      case "dispatch": {
        // The period caps hold a follow-up like a new Issue run. Its events stay unprocessed for a later poll.
        const budget = await budgets.check({ repository: ledger.repository, origin: { kind: "follow_up" }, requested_usd: decision.max_usd, now });
        if (!budget.allowed) {
          await this.notifyBudgetCaps(budget.reached, now, emitted);
          ledger = { ...ledger, last_polled_at: polled };
          break;
        }
        const queued = await this.recordFollowUp(ledger, pullRequest, { ...decision, max_usd: budget.max_usd });
        budgets.add(queued);
        const runId = queued.run_id;
        ledger = {
          ...ledger,
          runs: [...ledger.runs, { run_id: runId, event_ids: decision.event_ids }],
          ...(decision.ci === undefined ? {} : {
            last_ci_signature: decision.ci.signature,
            consecutive_failures: { ...ledger.consecutive_failures, ci: decision.ci.repeats },
          }),
          last_polled_at: polled,
        };
        slots.take(ledger.repository);
        dispatched.push(runId);
        break;
      }
    }
    await followUps.ledger.save(ledger);
  }

  /**
   * The settled CI failure of the pull request head, or undefined when there is none: no runs, still running or
   * settling, passed, or no CI source on this controller. The signature is computed from the failed jobs' names.
   */
  private async readCiFailure(ledger: FollowUpLedger, headSha: string, now: Date): Promise<CiFailure | undefined> {
    const source = this.dependencies.followUps?.ci;
    if (source === undefined) return undefined;
    let state: ReturnType<typeof ciStateOf>;
    const jobs: FailedCiJob[] = [];
    // An Actions API failure (a missing permission, an outage) never holds the review trigger or the poll: CI is left out.
    try {
      const runs = await source.listHeadRuns({ repository: ledger.repository, branch: ledger.branch, head_sha: headSha });
      state = ciStateOf(runs, { branch: ledger.branch, head_sha: headSha, now });
      if (state.kind !== "failed") return undefined;
      for (const run of state.runs) jobs.push(...await source.listFailedJobs({ repository: ledger.repository, run_id: run.id }));
    } catch (error: unknown) {
      this.warnFollowUp(errorMessage(`CI of ${ledger.repository}#${ledger.number} could not be read; left out this poll`, error));
      return undefined;
    }
    // A failed run whose jobs all succeeded on their latest attempt still counts, by its workflow name alone.
    const named = jobs.length > 0 ? jobs : state.runs.map((run) => ({ workflow: run.name, job: "" }));
    return { head_sha: headSha, run_ids: state.runs.map((run) => run.id), signature: ciSignature(named) };
  }

  /** The `ci` findings of a CI follow-up: at most MAX_FOLLOW_UP_CI_JOBS failed jobs, each with its log tail. */
  private async readCiFindings(repository: string, trigger: FollowUpCiTrigger): Promise<FollowUpFinding[]> {
    const source = this.dependencies.followUps?.ci;
    if (source === undefined) return [];
    const jobs: FailedCiJob[] = [];
    try {
      for (const runId of trigger.run_ids) jobs.push(...await source.listFailedJobs({ repository, run_id: runId }));
    } catch (error: unknown) {
      // Without the jobs the run goes on with its review findings; with none, it is superseded and its events come back.
      this.warnFollowUp(errorMessage(`Failed CI jobs for ${repository} could not be read; the follow-up goes on without them`, error));
      return [];
    }
    const findings: FollowUpFinding[] = [];
    for (const job of selectCiJobs(jobs)) {
      // A log that cannot be read is said so; the job name and the verify commands may still be enough to fix it.
      const tail = await source.readJobLogTail({ repository, job_id: job.job_id }).catch(() => undefined);
      findings.push(ciFinding(job, tail));
    }
    return findings;
  }

  private warnFollowUp(message: string): void {
    (this.dependencies.followUps?.warn ?? ((text: string) => process.stderr.write(`${text}\n`)))(message);
  }

  /** Posts a fixed comment on the ledger's pull request once per key. GitHub dedups by the marker as well. */
  private async notifyOnce(ledger: FollowUpLedger, key: string, message: string): Promise<FollowUpLedger> {
    if (ledger.notified.includes(key)) return ledger;
    await this.dependencies.followUps!.pullRequests.commentOnPullRequest(ledger.repository, ledger.number, message, key);
    return { ...ledger, notified: [...ledger.notified, key] };
  }

  /** The repository's follow-up policy, or undefined while its config is invalid (its Issues are blocked at dispatch). */
  private followUpPolicy(repository: string): FollowUpPolicy | undefined {
    const resolution = this.dependencies.repositoryConfig?.(repository);
    if (resolution !== undefined && !resolution.ok) return undefined;
    return resolution?.follow_up ?? this.dependencies.followUps?.policy;
  }

  private taskLimits(repository: string): RunRequest["limits"] {
    const resolution = this.dependencies.repositoryConfig?.(repository);
    return resolution?.ok === true ? resolution.limits : this.dependencies.limits;
  }

  /**
   * Saves a `queued` follow-up for the ledger's pull request, pinned to the head and base it was decided on. Its
   * findings are read by the worker right before launch. No size budget applies: a follow-up has no triage.
   */
  private async recordFollowUp(
    ledger: FollowUpLedger,
    pullRequest: PullRequestSnapshot,
    decision: { event_ids: string[]; review_ids: number[]; ci?: FollowUpCiTrigger; max_usd: number },
  ): Promise<RunRecord> {
    const policy = this.dependencies.modelDataPolicy(ledger.repository);
    if (policy === undefined) throw new Error(`Dispatch refused: no model data policy for ${ledger.repository}`);
    const resolution = this.dependencies.repositoryConfig?.(ledger.repository);
    const task: TaskRef = { provider: "github", repository: ledger.repository, issue_number: ledger.issue_number };
    const context = await this.dependencies.issue.fetchContext(task);
    const runId = this.createRunId();
    const startedAt = this.now().toISOString();
    const { max_usd_by_size: _bySize, ...taskLimits } = this.taskLimits(ledger.repository);
    const limits: RunRequest["limits"] = { ...taskLimits, max_usd: decision.max_usd };
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      kind: "follow_up",
      task,
      issue_context: context,
      workflow: this.dependencies.workflow,
      limits,
      workspace: { ...this.dependencies.workspace(task, runId), branch: ledger.branch, base_branch: pullRequest.base.ref },
      ...(resolution?.ok === true && resolution.setup !== undefined ? { setup: resolution.setup } : {}),
      ...(resolution?.ok === true && resolution.verify !== undefined ? { verify: resolution.verify } : {}),
      follow_up: { pull_request: { number: ledger.number, url: ledger.url }, head_sha: pullRequest.head.sha, findings: [] },
    };
    const queued: RunRecord = {
      run_id: runId,
      kind: "follow_up",
      follow_up: {
        pull_request: { number: ledger.number, url: ledger.url },
        origin_run_id: ledger.origin_run_id,
        head_sha: pullRequest.head.sha,
        trigger: {
          event_ids: [...decision.event_ids],
          review_ids: [...decision.review_ids],
          ...(decision.ci === undefined ? {} : { ci: { ...decision.ci, run_ids: [...decision.ci.run_ids] } }),
        },
      },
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
      model_data_policy: policy,
      ...(resolution?.ok === true ? { repository_config: { blob_sha: resolution.blob_sha, base_branch: pullRequest.base.ref } } : {}),
    };
    await this.dependencies.store.save(queued);
    return queued;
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
    if (starting.kind === "follow_up") {
      await this.startFollowUp(starting);
      return;
    }
    const requestPath = await this.dependencies.artifacts.writeRequest(record.request);
    await this.launch(record.request.task, starting, requestPath, true);
  }

  /**
   * Reads what the follow-up is to address, right before launch: the pull request must still be open at the head
   * dispatch pinned, and the triggering reviews must still request changes. Otherwise the run ends superseded and
   * starts nothing.
   */
  private async startFollowUp(starting: RunRecord): Promise<void> {
    const request = starting.request!;
    const followUp = starting.follow_up;
    const pullRequests = this.dependencies.followUps?.pullRequests;
    if (followUp === undefined || request.follow_up === undefined || pullRequests === undefined) {
      await this.blockWithNotice(starting, "Follow-up runs are not configured on this controller", "launch_failed");
      return;
    }
    const repository = request.task.repository;
    const pullRequest = await pullRequests.readPullRequest(repository, followUp.pull_request.number);
    if (pullRequest.state !== "open" || pullRequest.merged) {
      await this.supersede(starting, "The pull request was closed before the follow-up started");
      return;
    }
    if (pullRequest.head.sha !== followUp.head_sha) {
      await this.supersede(starting, "The pull request head moved before the follow-up started");
      return;
    }
    const reviewFindings = followUp.trigger.review_ids.length === 0
      ? []
      : await pullRequests.readReviewFindings(repository, followUp.pull_request.number, followUp.trigger.review_ids);
    const ciFindings = followUp.trigger.ci === undefined ? [] : await this.readCiFindings(repository, followUp.trigger.ci);
    const findings = [...reviewFindings, ...ciFindings];
    if (findings.length === 0) {
      await this.supersede(starting, "The triggering reviews no longer request changes and no failed CI job is left");
      return;
    }
    const withFindings: RunRecord = { ...starting, request: { ...request, follow_up: { ...request.follow_up, findings } } };
    await this.dependencies.store.save(withFindings);
    const requestPath = await this.dependencies.artifacts.writeRequest(withFindings.request!);
    await this.launch(request.task, withFindings, requestPath, true);
  }

  /**
   * Ends a follow-up that started nothing because the pull request changed under it. Nobody is notified: the change
   * was a person's. Its events go back to the ledger, so the next poll decides again on the new head.
   */
  private async supersede(record: RunRecord, reason: string): Promise<void> {
    const terminal: RunRecord = {
      ...record,
      state: "blocked",
      state_changed_at: this.now().toISOString(),
      block_reason: `Superseded: ${reason}`,
      ...(record.follow_up === undefined ? {} : { follow_up: { ...record.follow_up, superseded: true } }),
    };
    await this.dependencies.store.save(terminal);
    if (terminal.runner_cleanup_completed !== true) await this.cleanupRunner(terminal);
  }

  /** The repository's own bound on runs holding a slot, or infinity when it declares none. */
  repositoryBound(repository: string): number {
    const resolution = this.dependencies.repositoryConfig?.(repository);
    return resolution?.ok === true && resolution.max_concurrent_runs !== undefined ? resolution.max_concurrent_runs : Number.POSITIVE_INFINITY;
  }

  /**
   * Built even when the host sets no caps: a repository may declare its own caps in its config file, and those
   * must hold too. With no cap anywhere, every check allows the full request. Automations check against the
   * same ledger before they fire.
   */
  budgetLedger(records: readonly RunRecord[]): RecordBudgetLedger {
    const budgets = this.dependencies.budgets;
    // The repository's resolved (possibly narrowed) caps; the host's when its config is not resolved. An invalid config blocks the Issue first.
    return budgetLedgerFor(budgets, (repository) => {
      const resolution = this.dependencies.repositoryConfig?.(repository);
      return resolution?.ok === true ? resolution.budgets ?? {} : budgets?.per_repository[repository] ?? {};
    }, records);
  }

  /** Notifies each reached cap once per dispatch; the notifier dedups by the event id across ticks. */
  private async notifyBudgetCaps(reached: readonly CapUsage[], now: Date, emitted: Set<string>): Promise<void> {
    for (const cap of reached) {
      const event = budgetCapReachedEvent(cap, now);
      if (emitted.has(event.id)) continue;
      emitted.add(event.id);
      await this.notify(event);
    }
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
    const origin: RunOrigin = task.origin === undefined ? { kind: "issue" } : { kind: "automation", automation_id: task.origin.automation_id };
    const requested = automationLimits(repositoryConfig?.limits ?? this.dependencies.limits, repositoryConfig, task);
    const now = this.now();
    const decision = await ledger.check({ repository: task.repository, origin, requested_usd: requested.max_usd, now });
    if (!decision.allowed) {
      await this.notifyBudgetCaps(decision.reached, now, emitted);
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
    const queued = await this.recordQueued(task, context, policy, repositoryConfig, limits, origin);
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
        // A follow-up's retry still adds to the pull request's own branch.
        ...(record.kind === "follow_up" ? { branch: record.request.workspace.branch } : {}),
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
    origin: RunOrigin,
  ): Promise<RunRecord> {
    const runId = this.createRunId();
    const startedAt = this.now().toISOString();
    const workspace = this.dependencies.workspace(task, runId);
    // The origin is the controller's own knowledge; the run request (and the runner) never carries it.
    const { origin: _taskOrigin, ...requestTask } = task;
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task: requestTask,
      issue_context: context,
      workflow: this.dependencies.workflow,
      limits,
      workspace: repositoryConfig === undefined ? workspace : { ...workspace, base_branch: repositoryConfig.base_branch },
      ...(repositoryConfig?.setup === undefined ? {} : { setup: repositoryConfig.setup }),
      ...(repositoryConfig?.knowledge === undefined ? {} : { knowledge: await this.requestKnowledge(task.repository, repositoryConfig.knowledge) }),
      ...(repositoryConfig?.verify === undefined ? {} : { verify: repositoryConfig.verify }),
      ...(repositoryConfig?.reviewRisk === undefined ? {} : { review_risk: repositoryConfig.reviewRisk }),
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
      ...(origin.kind === "issue" ? {} : { origin }),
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
    if (markRunning) {
      if (starting.kind === "follow_up") await this.followUpPullRequests().setPullRequestRunning(task.repository, starting.follow_up!.pull_request.number, true);
      else await this.dependencies.issue.markRunning(task);
    }

    let launched;
    try {
      launched = await this.dependencies.runner.launch(requestPath);
    } catch (error: unknown) {
      if (error instanceof PullRequestHeadMovedError && starting.kind === "follow_up") {
        await this.supersede(starting, error.message);
        await this.followUpPullRequests().setPullRequestRunning(task.repository, starting.follow_up!.pull_request.number, false);
        return;
      }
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
    if (record.kind === "follow_up") {
      await this.publishFollowUp(request, record, result);
      return;
    }
    if (result.status === "no_changes") {
      await this.blockWithNotice(record, "Invalid run result: no_changes is valid only for a follow-up run", "invalid_result");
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
      const risk = reviewRiskOutcome(request.review_risk, result.artifacts, result.risk_path_matches);
      body = `${body}\n\n${verification.text}\n\n${risk.text}`;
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
      if (risk.apply) {
        const labeler = this.dependencies.pullRequestLabeler;
        if (labeler === undefined) throw new Error("review_risk.mode is label but no pull request labeler is configured");
        // Idempotent, so a reconcile after a crash between here and markDone applies it again harmlessly.
        await labeler.applyRiskLabel(task, pullRequestUrl, risk.label);
      }
      // Before markDone: a crash between the two must not leave an autopilot pull request without a ledger.
      await this.createLedger(request, record, pullRequestUrl);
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
      await this.scheduleRetry(record);
      return;
    }

    const message = result.artifacts.message ?? `Runner finished with status ${result.status}`;
    await this.dependencies.issue.markBlocked(task, message, record.run_id);
    // The runner's message is model output; the notification carries only the code's fixed text.
    await this.notifyRunBlocked(record, task, result.status === "blocked" ? "workflow_blocked" : "workflow_failed");
    await this.dependencies.store.save(transition(record, {
      type: "result_received",
      status: result.status as "blocked" | "failed",
    }, this.now()));
  }

  private async scheduleRetry(record: RunRecord): Promise<void> {
    const retrying = transition(record, { type: "retryable_failure" }, this.now());
    await this.dependencies.store.save({
      ...retrying,
      next_attempt_at: new Date(this.now().getTime() + retryDelayMs(retrying.attempt)).toISOString(),
    });
  }

  /** Records the pull request an Issue run opened as an autopilot pull request. Idempotent; skipped without follow-ups. */
  private async createLedger(request: RunRequest, record: RunRecord, pullRequestUrl: string): Promise<void> {
    const ledgers = this.dependencies.followUps?.ledger;
    const number = pullRequestNumberOf(pullRequestUrl);
    if (ledgers === undefined || number === undefined) return;
    if (await ledgers.load(request.task.repository, number) !== undefined) return;
    await ledgers.save({
      schema_version: 1,
      repository: request.task.repository,
      number,
      url: pullRequestUrl,
      branch: request.workspace.branch,
      origin_run_id: record.run_id,
      issue_number: request.task.issue_number,
      created_at: this.now().toISOString(),
      runs: [],
      notified: [],
      consecutive_failures: { run: 0 },
    });
  }

  /**
   * Ends a follow-up. A success or no_changes result answers every finding on the pull request and leaves the Issue
   * as it is (it is done already); markDone is never called and no pull request is opened. Any other result is
   * reported on the pull request, not the Issue.
   */
  private async publishFollowUp(request: RunRequest, record: RunRecord, result: RunResult): Promise<void> {
    const pullRequests = this.followUpPullRequests();
    const number = record.follow_up!.pull_request.number;
    if (result.status === "succeeded" || result.status === "no_changes") {
      let dispositions: FollowUpDisposition[];
      try {
        if (result.status === "succeeded" && requiredArtifact(result, "branch") !== request.workspace.branch) {
          throw new Error("Run result branch does not match the pull request branch");
        }
        dispositions = parseFollowUpDispositions(result.artifacts.dispositions, request.follow_up?.findings ?? [], result.status === "no_changes");
      } catch (error: unknown) {
        await this.blockWithNotice(record, errorMessage("Invalid run result", error), "invalid_result");
        return;
      }
      // A no_changes result pushed nothing, so only new commits need the declared commands to have passed on them.
      if (result.status === "succeeded") {
        const verification = verificationSection(request.verify, result.artifacts.harness_verification);
        if (!verification.ok) {
          await this.blockWithNotice(record, `Harness verification did not pass: ${verification.reason}; the follow-up commits were pushed to ${request.workspace.branch}`, "verification_failed");
          return;
        }
      }
      const stopped = await this.activeStop();
      if (stopped !== undefined) {
        await this.stopRun(record.run_id, stopped);
        return;
      }
      await this.replyToFindings(record, request, dispositions);
      const stoppedBeforeDone = await this.activeStop();
      if (stoppedBeforeDone !== undefined) {
        await this.stopRun(record.run_id, `${stoppedBeforeDone}; the follow-up replies were posted`);
        return;
      }
      await pullRequests.setPullRequestRunning(request.task.repository, number, false);
      await this.dependencies.store.save(transition(record, { type: "result_received", status: "succeeded" }, this.now()));
      return;
    }
    if (isRetryableFailure(result)) {
      await this.scheduleRetry(record);
      return;
    }
    // A follow-up has no question round on the pull request: its questions are reported like a block.
    let message = result.artifacts.message ?? `Runner finished with status ${result.status}`;
    if (result.status === "needs_info") {
      try {
        message = `Follow-up needs information:\n\n${parseQuestions(requiredArtifact(result, "questions")).map((question) => `- ${question}`).join("\n")}`;
      } catch {
        message = "Follow-up needs information, but its questions were invalid";
      }
    }
    await this.notifyBlocked(record, message);
    // Like an Issue run's block: the notification carries only the code's fixed text, never the model's message.
    await this.notifyRunBlocked(record, request.task, result.status === "failed" ? "workflow_failed" : "workflow_blocked");
    await this.dependencies.store.save({
      ...transition(record, { type: "result_received", status: result.status === "failed" ? "failed" : "blocked" }, this.now()),
      block_reason: message,
    });
  }

  /**
   * Replies to each finding: an inline comment in its own thread, review-level findings in one pull request comment.
   * Each reply carries an idempotency marker, so a replay after a crash posts nothing twice.
   */
  private async replyToFindings(record: RunRecord, request: RunRequest, dispositions: readonly FollowUpDisposition[]): Promise<void> {
    const pullRequests = this.followUpPullRequests();
    const repository = request.task.repository;
    const number = record.follow_up!.pull_request.number;
    const findings = request.follow_up?.findings ?? [];
    const reviewLevel: string[] = [];
    for (const disposition of dispositions) {
      const finding = findings.find((candidate) => candidate.id === disposition.finding_id)!;
      const commentId = reviewCommentIdOf(finding);
      const text = renderDisposition(disposition);
      if (commentId === undefined) {
        reviewLevel.push(`### ${finding.id}\n\n${text}`);
        continue;
      }
      await pullRequests.replyToReviewComment(repository, number, commentId, `autopilot follow-up の対応: ${text}`, replyKey(record.run_id, finding.id));
    }
    if (reviewLevel.length > 0) {
      await pullRequests.commentOnPullRequest(
        repository,
        number,
        ["autopilot follow-up の対応 (レビューと CI の失敗)", ...reviewLevel].join("\n\n"),
        replyKey(record.run_id, "reviews"),
      );
    }
  }

  /** Reports a block where its reader is: the pull request for a follow-up, the Issue otherwise. */
  private async notifyBlocked(record: RunRecord, message: string): Promise<void> {
    const request = record.request!;
    if (record.kind !== "follow_up") {
      await this.dependencies.issue.markBlocked(request.task, message, record.run_id);
      return;
    }
    const pullRequests = this.followUpPullRequests();
    const number = record.follow_up!.pull_request.number;
    await pullRequests.commentOnPullRequest(
      request.task.repository,
      number,
      `autopilot の follow-up run (${record.run_id}) が止まりました。\n\n${message}`,
      `follow-up-blocked:${record.run_id}`,
    );
    await pullRequests.setPullRequestRunning(request.task.repository, number, false);
  }

  private followUpPullRequests(): PullRequestSource {
    const pullRequests = this.dependencies.followUps?.pullRequests;
    if (pullRequests === undefined) throw new PermanentRunnerError("Follow-up runs are not configured on this controller");
    return pullRequests;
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
      await this.notifyBlocked(record, notice.message);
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

/**
 * An automation Issue's run budget is narrowed to its automation's `max_usd`, which config resolution already
 * holds within the task budget. An automation no longer declared keeps the repository's limits; its run is
 * still charged to the automation caps by its origin.
 */
function automationLimits(limits: RunRequest["limits"], config: ResolvedRepositoryConfig | undefined, task: TaskRef): RunRequest["limits"] {
  if (task.origin === undefined) return limits;
  const automationId = task.origin.automation_id;
  const maxUsd = config?.automations?.find((automation) => automation.id === automationId)?.limits.max_usd;
  return maxUsd === undefined || maxUsd >= limits.max_usd ? limits : { ...limits, max_usd: maxUsd };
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
export function holdsSlot(record: RunRecord, owned: ReadonlySet<string>): boolean {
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
