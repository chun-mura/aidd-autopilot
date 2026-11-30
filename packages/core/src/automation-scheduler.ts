import { randomUUID } from "node:crypto";
import {
  boundJobNames,
  decideTrigger,
  FIRE_ID_PREFIX,
  initialAutomationState,
  isTerminalFire,
  recentFires,
  renderAutomationIssue,
  withDiscard,
  withFire,
  type AutomationState,
  type DiscardEntry,
  type DiscardReason,
  type FireRecord,
  type FireState,
  type ResolvedAutomation,
  type TriggerData,
  type WorkflowRunSummary,
} from "./automation.js";
import { reservesBudget, type BudgetLedger, type RecordBudgetLedger } from "./budget.js";
import type { Notifier } from "./notifications.js";
import type { RunRecord } from "./run-record.js";
import type {
  AutomationIssueSink,
  AutomationPreflight,
  AutomationStateStore,
  FireStore,
  PendingAutomationIssue,
  WorkflowRunSource,
} from "./ports.js";
import type { RepositoryConfigResolution, ResolvedRepositoryConfig } from "./repository-config.js";

/** The period ledger, plus reservations for automation work that has no RunRecord yet. */
export type AutomationLedger = BudgetLedger & Pick<RecordBudgetLedger, "reserve">;

/** What one run of this automation may spend: its own `max_usd`, else the repository's (also for an undeclared id). */
function runBudget(resolution: RepositoryConfigResolution, automationId: string): number {
  if (!resolution.ok) return 0;
  return resolution.automations?.find((automation) => automation.id === automationId)?.limits.max_usd ?? resolution.limits.max_usd;
}

export interface AutomationSchedulerDependencies {
  states: AutomationStateStore;
  fires: FireStore;
  issues: AutomationIssueSink;
  workflowRuns: WorkflowRunSource;
  preflight: AutomationPreflight;
  repositories: readonly string[];
  /** The resolutions the tick's dispatch gate loaded. */
  repositoryConfig: (repository: string) => RepositoryConfigResolution;
  /** True when the host sets an automation period cap (hasAutomationCap). Automations fire only then. */
  automationCapConfigured: boolean;
  /** How late a scheduled slot may still fire. Older slots are discarded as stale. */
  catchUpWindowMinutes: number;
  /** The active stop's message, or undefined. Checked before every container start and before the Issue is opened. */
  emergencyStop?: () => Promise<string | undefined>;
  notifier?: Notifier;
  createFireId?: () => string;
  now?: () => Date;
}

/** What the tick decided for one automation. dry-run prints these. */
export interface AutomationDecision {
  repository: string;
  automation_id: string;
  outcome:
    | "initialized"
    | "idle"
    | "fired"
    | "waiting_for_slot"
    | "already_fired"
    | "automation_budget_not_configured"
    | DiscardReason;
  trigger_key?: string;
  fire_id?: string;
}

export interface AutomationSlots {
  /** Slots still free after the tick's dispatch. */
  free: number;
  /** Slots held per repository, runs and fires together. */
  activeByRepository: Map<string, number>;
  /** The repository's own bound, or infinity. */
  repositoryBound: (repository: string) => number;
}

export interface AutomationEvaluation {
  fire_ids: string[];
  decisions: AutomationDecision[];
  failures: Array<{ id: string; error: unknown }>;
}

/**
 * Decides automation fires in the tick and carries each fire to its Issue in a worker. The tick only writes
 * a `queued` fire record and the automation's state; the slow parts (the fixed copy, the preflight container,
 * the GitHub calls) run in the fire's own worker under its run lock, like a run.
 */
export class AutomationScheduler {
  private readonly now: () => Date;
  private readonly createFireId: () => string;

  constructor(private readonly dependencies: AutomationSchedulerDependencies) {
    this.now = dependencies.now ?? (() => new Date());
    this.createFireId = dependencies.createFireId ?? (() => `${FIRE_ID_PREFIX}${randomUUID()}`);
  }

  /**
   * One pass over every declared automation, under the tick lock. A fire takes one of the free slots; with none
   * left, a due fire waits and its state is not advanced, so the next tick decides it again. Under an emergency
   * stop nothing is decided and no state moves. With `dryRun`, nothing is written and nobody is notified.
   */
  async evaluate(input: {
    ledger: AutomationLedger;
    /** The RunRecords the ledger was built from: an automation Issue with an unfinished run is already reserved there. */
    records: readonly RunRecord[];
    slots: AutomationSlots;
    dryRun?: boolean;
  }): Promise<AutomationEvaluation> {
    const result: AutomationEvaluation = { fire_ids: [], decisions: [], failures: [] };
    if (await this.activeStop() !== undefined) return result;
    const slots = { free: input.slots.free, active: new Map(input.slots.activeByRepository), bound: input.slots.repositoryBound };
    const fires = await this.dependencies.fires.list();
    const now = this.now();
    const ready: Array<{ repository: string; resolution: ResolvedRepositoryConfig; pending: readonly PendingAutomationIssue[] }> = [];
    for (const repository of this.dependencies.repositories) {
      const resolution = this.dependencies.repositoryConfig(repository);
      // An invalid config already blocks the repository's Issues; its automations neither fire nor lose state.
      if (!resolution.ok) continue;
      const automations = resolution.automations ?? [];
      try {
        if (input.dryRun !== true) await this.forgetUndeclared(repository, automations);
        if (automations.length === 0) continue;
        if (!this.dependencies.automationCapConfigured) {
          for (const automation of automations) result.decisions.push({ repository, automation_id: automation.id, outcome: "automation_budget_not_configured" });
          continue;
        }
        ready.push({ repository, resolution, pending: await this.dependencies.issues.listPendingAutomationIssues(repository) });
      } catch (error: unknown) {
        result.failures.push({ id: `automations:${repository}`, error });
      }
    }
    // Work that will become an automation run but has no RunRecord yet is reserved first, across every
    // repository, so the pre-fire check sees what in-flight fires and undispatched Issues may still spend.
    for (const fire of fires) {
      if (isTerminalFire(fire.state)) continue;
      const resolution = this.dependencies.repositoryConfig(fire.repository);
      input.ledger.reserve({ repository: fire.repository, origin: { kind: "automation", automation_id: fire.automation_id }, usd: runBudget(resolution, fire.automation_id), at: now });
    }
    for (const { repository, resolution, pending } of ready) {
      for (const issue of pending) {
        // Only an unfinished run already reserves this Issue's budget. A finished one charges what it spent, and
        // an Issue labeled again for another run would spend once more.
        if (input.records.some((record) => record.request?.task.repository === repository && record.request.task.issue_number === issue.issue_number && reservesBudget(record))) continue;
        input.ledger.reserve({ repository, origin: { kind: "automation", automation_id: issue.automation_id }, usd: runBudget(resolution, issue.automation_id), at: now });
      }
    }
    for (const { repository, resolution, pending } of ready) {
      try {
        await this.evaluateRepository(repository, resolution, pending, fires, input.ledger, slots, input.dryRun === true, result);
      } catch (error: unknown) {
        result.failures.push({ id: `automations:${repository}`, error });
      }
    }
    return result;
  }

  private async evaluateRepository(
    repository: string,
    resolution: ResolvedRepositoryConfig,
    pending: readonly PendingAutomationIssue[],
    fires: readonly FireRecord[],
    ledger: AutomationLedger,
    slots: { free: number; active: Map<string, number>; bound: (repository: string) => number },
    dryRun: boolean,
    result: AutomationEvaluation,
  ): Promise<void> {
    const automations = resolution.automations ?? [];
    const ciRuns = automations.some((automation) => automation.trigger.kind === "ci_failure")
      ? await this.dependencies.workflowRuns.listCompletedRuns({ repository, branch: resolution.base_branch })
      : [];
    for (const automation of automations) {
      const decision = await this.evaluateAutomation({ repository, resolution, automation, fires, pending, ciRuns, ledger, slots, dryRun });
      result.decisions.push(decision);
      if (decision.outcome === "fired" && decision.fire_id !== undefined) result.fire_ids.push(decision.fire_id);
    }
  }

  private async evaluateAutomation(input: {
    repository: string;
    resolution: ResolvedRepositoryConfig;
    automation: ResolvedAutomation;
    fires: readonly FireRecord[];
    pending: readonly PendingAutomationIssue[];
    ciRuns: readonly WorkflowRunSummary[];
    ledger: AutomationLedger;
    slots: { free: number; active: Map<string, number>; bound: (repository: string) => number };
    dryRun: boolean;
  }): Promise<AutomationDecision> {
    const { repository, automation, dryRun } = input;
    const now = this.now();
    const base = { repository, automation_id: automation.id };
    const state = await this.dependencies.states.load(repository, automation.id);
    if (state === undefined) {
      // First sight (a new declaration, or a recreated data directory): nothing in the past fires.
      if (!dryRun) await this.saveState(initialAutomationState({ repository, automation, now, ciRuns: input.ciRuns }), []);
      return { ...base, outcome: "initialized" };
    }
    const trigger = decideTrigger({ repository, automation, state, now, catchUpWindowMinutes: this.dependencies.catchUpWindowMinutes, ciRuns: input.ciRuns });
    if (trigger.kind === "none") {
      if (!dryRun && JSON.stringify(trigger.state) !== JSON.stringify(state)) await this.saveState(trigger.state, []);
      return { ...base, outcome: "idle" };
    }
    if (trigger.kind === "stale") return this.discard(base, trigger.state, "stale_slot", trigger.trigger_key, dryRun);

    // A fire record already written for this trigger means a tick died between the record and the state: repair the state only.
    const existing = input.fires.find((fire) => fire.repository === repository && fire.automation_id === automation.id && fire.trigger_key === trigger.trigger_key);
    if (existing !== undefined) {
      if (!dryRun) await this.saveState(withFire(trigger.advanced, { at: new Date(existing.created_at), fire_id: existing.fire_id, trigger_key: trigger.trigger_key }), []);
      return { ...base, outcome: "already_fired", trigger_key: trigger.trigger_key, fire_id: existing.fire_id };
    }
    if (recentFires(state, now).length >= automation.limits.max_fires_per_hour) {
      return this.discard(base, trigger.advanced, "rate_limited", trigger.trigger_key, dryRun);
    }
    const inFlight = input.pending.filter((issue) => issue.automation_id === automation.id).length
      + input.fires.filter((fire) => fire.repository === repository && fire.automation_id === automation.id && !isTerminalFire(fire.state)).length;
    if (inFlight >= automation.limits.max_concurrent) {
      return this.discard(base, trigger.advanced, "concurrency_limited", trigger.trigger_key, dryRun);
    }
    const origin = { kind: "automation" as const, automation_id: automation.id };
    const requested = runBudget(input.resolution, automation.id);
    const budget = await input.ledger.check({ repository, origin, requested_usd: requested, now });
    if (!budget.allowed) return this.discard(base, trigger.advanced, "budget_exhausted", trigger.trigger_key, dryRun);
    const active = input.slots.active.get(repository) ?? 0;
    if (input.slots.free <= 0 || active >= input.slots.bound(repository)) {
      // The state is not advanced: the next tick decides the same trigger again (until a slot goes stale).
      if (!dryRun && JSON.stringify(trigger.waiting) !== JSON.stringify(state)) await this.saveState(trigger.waiting, []);
      return { ...base, outcome: "waiting_for_slot", trigger_key: trigger.trigger_key };
    }
    // The fire's run budget is reserved at once, so the next automation in this tick sees it.
    input.ledger.reserve({ repository, origin, usd: requested, at: now });
    input.slots.free -= 1;
    input.slots.active.set(repository, active + 1);
    if (dryRun) return { ...base, outcome: "fired", trigger_key: trigger.trigger_key };

    const data = await this.withJobNames(repository, trigger.trigger);
    const fireId = this.createFireId();
    const createdAt = now.toISOString();
    const record: FireRecord = {
      fire_id: fireId,
      repository,
      automation_id: automation.id,
      state: "queued",
      created_at: createdAt,
      state_changed_at: createdAt,
      trigger_key: trigger.trigger_key,
      trigger: data,
      base_branch: input.resolution.base_branch,
      ...(automation.preflight === undefined ? {} : { preflight: automation.preflight }),
      issue: renderAutomationIssue(automation, data),
    };
    // The record first, then the state: a crash between them is repaired from the record by the next tick.
    await this.dependencies.fires.save(record);
    await this.saveState(withFire(trigger.advanced, { at: now, fire_id: fireId, trigger_key: trigger.trigger_key }), []);
    return { ...base, outcome: "fired", trigger_key: trigger.trigger_key, fire_id: fireId };
  }

  private async withJobNames(repository: string, trigger: TriggerData): Promise<TriggerData> {
    if (trigger.kind !== "ci_failure") return trigger;
    const names = await this.dependencies.workflowRuns.listFailedJobNames({ repository, run_id: trigger.run_id });
    return { ...trigger, failed_jobs: boundJobNames(names) };
  }

  private async discard(
    base: { repository: string; automation_id: string },
    state: AutomationState,
    reason: DiscardReason,
    triggerKey: string,
    dryRun: boolean,
  ): Promise<AutomationDecision> {
    if (!dryRun) {
      const now = this.now();
      await this.saveState(state, [{ at: now.toISOString(), reason, trigger_key: triggerKey }]);
      await this.notifyDiscard(base.repository, base.automation_id, reason, triggerKey, now);
    }
    return { ...base, outcome: reason, trigger_key: triggerKey };
  }

  /** Writes the decided state. Discards a worker appended since the tick read the state are kept. */
  private async saveState(next: AutomationState, added: DiscardEntry[]): Promise<void> {
    await this.dependencies.states.update(next.repository, next.automation_id, (current) => {
      const discarded = [...(current?.discarded ?? next.discarded), ...added];
      return discarded.reduce((state, entry) => withDiscard(state, entry), { ...next, discarded: [] as DiscardEntry[] });
    });
  }

  /** A removed declaration's state goes, so declaring it again starts fresh (nothing in the past fires). */
  private async forgetUndeclared(repository: string, automations: readonly ResolvedAutomation[]): Promise<void> {
    const declared = new Set(automations.map((automation) => automation.id));
    for (const state of await this.dependencies.states.list()) {
      if (state.repository === repository && !declared.has(state.automation_id)) await this.dependencies.states.remove(repository, state.automation_id);
    }
  }

  private async notifyDiscard(repository: string, automationId: string, reason: DiscardReason, key: string, now: Date): Promise<void> {
    try {
      await this.dependencies.notifier?.notify({
        type: "automation_discarded",
        id: `automation_discarded:${repository}:${automationId}:${key}`,
        occurred_at: now.toISOString(),
        repository,
        automation_id: automationId,
        reason,
      });
    } catch {
      // Intentionally ignored: notification is best effort and never changes the automation's state.
    }
  }

  /**
   * Carries one fire as far as it goes, for the worker that holds its run lock. A fire found in `preflight`
   * lost its worker during the preflight: its containers are removed and it fails closed, without an Issue.
   */
  async advance(fireId: string): Promise<void> {
    let record = await this.load(fireId);
    if (isTerminalFire(record.state)) return;
    if (record.state === "preflight") {
      await this.dependencies.preflight.cleanup(fireId);
      await this.finish(record, "failed", "the worker stopped during the preflight; the fire fails closed");
      return;
    }
    if (record.state === "queued") {
      const stopped = await this.activeStop();
      if (stopped !== undefined) {
        await this.finish(record, "stopped", stopped);
        return;
      }
      if (record.preflight !== undefined) {
        const passed = await this.runPreflight(record);
        if (!passed) return;
        record = await this.load(fireId);
      } else {
        record = await this.save(record, "creating");
      }
    }
    if (record.state !== "creating") return;
    const stopped = await this.activeStop();
    if (stopped !== undefined) {
      await this.finish(record, "stopped", stopped);
      return;
    }
    let issueNumber: number;
    try {
      issueNumber = await this.dependencies.issues.createAutomationIssue({
        repository: record.repository,
        automation_id: record.automation_id,
        fire_id: record.fire_id,
        title: record.issue.title,
        body: record.issue.body,
        created_after: record.created_at,
      });
    } catch (error: unknown) {
      // Fail closed: no Issue. The next trigger fires again within the limits.
      await this.finish(record, "failed", `the Issue could not be opened: ${errorText(error)}`);
      return;
    }
    await this.save({ ...record, issue_number: issueNumber }, "issue_created");
  }

  /** Returns true when the preflight exited 0 and the fire moved on to `creating`. Every other outcome ends the fire. */
  private async runPreflight(record: FireRecord): Promise<boolean> {
    const preflight = record.preflight!;
    const running = await this.save(record, "preflight");
    let outcome: Awaited<ReturnType<AutomationPreflight["run"]>> | undefined;
    let failure: string | undefined;
    try {
      await this.dependencies.preflight.prepare({ fire_id: record.fire_id, repository: record.repository, base_branch: record.base_branch });
      // The last check before the container starts.
      const stopped = await this.activeStop();
      if (stopped !== undefined) {
        await this.dependencies.preflight.cleanup(record.fire_id);
        await this.finish(running, "stopped", stopped);
        return false;
      }
      outcome = await this.dependencies.preflight.run({
        fire_id: record.fire_id,
        repository: record.repository,
        commands: preflight.commands,
        timeout_seconds: preflight.timeout_seconds,
      });
    } catch (error: unknown) {
      failure = `preflight could not run: ${errorText(error)}`;
    }
    await this.dependencies.preflight.cleanup(record.fire_id);
    // A stop that removed the container makes the preflight fail; the fire ends with the stop's reason.
    const stopped = await this.activeStop();
    if (stopped !== undefined) {
      await this.finish(running, "stopped", stopped);
      return false;
    }
    if (outcome !== undefined && outcome.exit_code === 0 && !outcome.timed_out) {
      await this.save(running, "creating");
      return true;
    }
    const detail = failure ?? `preflight exited ${outcome!.exit_code}${outcome!.timed_out ? " (timed out)" : ""}${outcome!.output_tail.length === 0 ? "" : `: ${outcome!.output_tail}`}`;
    await this.finish(running, "skipped", detail);
    const now = this.now();
    await this.dependencies.states.update(record.repository, record.automation_id, (current) => current === undefined
      ? current
      : withDiscard(current, { at: now.toISOString(), reason: "preflight_failed", trigger_key: record.trigger_key, fire_id: record.fire_id, detail }));
    await this.notifyDiscard(record.repository, record.automation_id, "preflight_failed", record.fire_id, now);
    return false;
  }

  /** Ends an unfinished fire for an emergency stop: its containers go first. A finished fire is left as it is. */
  async stop(fireId: string, reason: string): Promise<void> {
    const record = await this.load(fireId);
    if (isTerminalFire(record.state)) return;
    await this.dependencies.preflight.cleanup(fireId);
    await this.finish(record, "stopped", reason);
  }

  private async load(fireId: string): Promise<FireRecord> {
    const record = await this.dependencies.fires.load(fireId);
    if (record === undefined) throw new Error(`Fire record not found: ${fireId}`);
    return record;
  }

  private async save(record: FireRecord, state: FireState): Promise<FireRecord> {
    const next = { ...record, state, state_changed_at: this.now().toISOString() };
    await this.dependencies.fires.save(next);
    return next;
  }

  private async finish(record: FireRecord, state: Extract<FireState, "skipped" | "stopped" | "failed">, outcome: string): Promise<void> {
    await this.save({ ...record, outcome: outcome.slice(0, 2000) }, state);
  }

  private async activeStop(): Promise<string | undefined> {
    return this.dependencies.emergencyStop === undefined ? undefined : this.dependencies.emergencyStop();
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[^\x20-\x7e]/g, "").slice(0, 300);
}
