import type { NotificationEvent } from "./notifications.js";
import type { RunRecord } from "./run-record.js";

/**
 * Period budgets: daily and monthly USD caps for all runs together and for each repository.
 *
 * Periods are UTC calendar days and months. A run is charged to the period that contains its dispatch time
 * (`started_at`, the time its RunRecord was first written), for its whole life: every execution, retries
 * included. While a run is unfinished it also reserves what it may still spend (its task budget less what it
 * has consumed), so the cap check sees the worst case. A run's spend therefore never moves between periods,
 * and every run's task budget was inside its period's cap when it was dispatched. Money a run started
 * yesterday spends today counts against yesterday, which reserved it. The task's wall-clock limit bounds how
 * long after dispatch that can happen.
 */

export interface PeriodCaps {
  daily_usd?: number;
  monthly_usd?: number;
}

/**
 * The host's period caps. `per_repository` caps apply to one repository's runs only. `automation` caps apply to
 * the runs of automation Issues only, across every repository, so automations cannot use up the budget people's
 * Issues need. Automations fire only when `automation` sets at least one cap.
 */
export interface HostBudgets extends PeriodCaps {
  per_repository: Record<string, PeriodCaps>;
  automation?: PeriodCaps;
}

/** True when the host caps what automation runs may spend in a period. Automations do not fire without it. */
export function hasAutomationCap(budgets: HostBudgets | undefined): boolean {
  return budgets?.automation?.daily_usd !== undefined || budgets?.automation?.monthly_usd !== undefined;
}

export type BudgetPeriod = "daily" | "monthly";

/** Who asked for a run. Runs without a recorded origin are Issue runs. */
export type RunOrigin = { kind: "issue" } | { kind: "automation"; automation_id: string } | { kind: "follow_up" };

/** A run is not dispatched with less than this: it could not finish anything useful. */
export const MIN_RUN_BUDGET_USD = 0.5;

export interface CapUsage {
  /** `automation` counts only the runs of automation Issues. */
  scope: "global" | "repository" | "automation";
  /** Set for repository caps. */
  repository?: string;
  period: BudgetPeriod;
  /** UTC day (2026-11-30) or month (2026-11). */
  period_key: string;
  cap_usd: number;
  /** Consumed by runs charged to this period. */
  spent_usd: number;
  /** What unfinished runs charged to this period may still spend. */
  reserved_usd: number;
  remaining_usd: number;
}

export interface BudgetCheckInput {
  repository: string;
  origin: RunOrigin;
  /** The run's own budget before the period caps. */
  requested_usd: number;
  now: Date;
}

export type BudgetDecision =
  | { allowed: true; max_usd: number }
  | { allowed: false; reason: string; reached: CapUsage[] };

/** Decides whether a new run fits the period caps, and how large its budget may be. */
export interface BudgetLedger {
  check(input: BudgetCheckInput): Promise<BudgetDecision>;
}

/** The UTC day or month that contains `at`. */
export function periodKey(period: BudgetPeriod, at: Date): string {
  const iso = at.toISOString();
  return period === "daily" ? iso.slice(0, 10) : iso.slice(0, 7);
}

/** The instant a run's spend is charged at: its dispatch time. Undefined when the record has no readable time. */
export function chargedAt(record: Pick<RunRecord, "started_at" | "state_changed_at">): Date | undefined {
  const at = new Date(record.started_at ?? record.state_changed_at);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** What one run counts against its period: what it consumed, and what it may still spend while unfinished. */
export function runCharge(record: RunRecord): { spent_usd: number; reserved_usd: number } {
  const spent = finiteNonNegative(record.consumed_usd) ?? 0;
  if (!reservesBudget(record)) return { spent_usd: spent, reserved_usd: 0 };
  const budget = finiteNonNegative((record.task_limits ?? record.request?.limits)?.max_usd) ?? 0;
  return { spent_usd: spent, reserved_usd: Math.max(0, budget - spent) };
}

export function repositoryOfRun(record: RunRecord): string | undefined {
  return record.request?.task.repository;
}

/**
 * The ledger over a set of RunRecords. The caller holds the tick lock while it checks and records, so two
 * dispatches never decide from the same records. A run dispatched after construction is added with `add`.
 */
export class RecordBudgetLedger implements BudgetLedger {
  private readonly records: RunRecord[];
  private readonly reservations: Array<{ repository: string; origin: RunOrigin; usd: number; at: Date }> = [];

  constructor(
    private readonly caps: { global: PeriodCaps; repository: (repository: string) => PeriodCaps; automation?: PeriodCaps },
    records: readonly RunRecord[],
  ) {
    this.records = [...records];
  }

  add(record: RunRecord): void {
    this.records.push(record);
  }

  /**
   * Counts work that will become a run but has no RunRecord yet (an automation fire in progress, or an automation
   * Issue not dispatched yet) as reserved at `usd`, charged to the period that contains `at`.
   */
  reserve(input: { repository: string; origin: RunOrigin; usd: number; at: Date }): void {
    this.reservations.push({ ...input, usd: finiteNonNegative(input.usd) ?? 0 });
  }

  /**
   * Allows the run when every cap that applies has at least MIN_RUN_BUDGET_USD left (or the whole request,
   * when that is smaller), and grants the request lowered to the smallest remainder. An automation run is also
   * held to the automation caps.
   */
  async check(input: BudgetCheckInput): Promise<BudgetDecision> {
    const caps = [...this.capsFor(input.repository), ...(input.origin.kind === "automation" ? this.automationCaps() : [])];
    const usages = caps.map((cap) => this.usage(cap, input.now));
    const remaining = Math.min(input.requested_usd, ...usages.map((usage) => usage.remaining_usd));
    const needed = Math.min(MIN_RUN_BUDGET_USD, input.requested_usd);
    const reached = usages.filter((usage) => usage.remaining_usd < needed);
    if (reached.length > 0) return { allowed: false, reason: budgetCapReason(reached), reached };
    return { allowed: true, max_usd: roundUsd(Math.max(0, remaining)) };
  }

  /** Every configured cap for these repositories, and the automation caps, as of `now`. */
  usages(repositories: readonly string[], now: Date): CapUsage[] {
    const caps = [...this.capsFor(undefined), ...repositories.flatMap((repository) => this.repositoryCaps(repository)), ...this.automationCaps()];
    return caps.map((cap) => this.usage(cap, now));
  }

  private capsFor(repository: string | undefined): Cap[] {
    return [...capsOf(this.caps.global, "global"), ...(repository === undefined ? [] : this.repositoryCaps(repository))];
  }

  private repositoryCaps(repository: string): Cap[] {
    return capsOf(this.caps.repository(repository), "repository", repository);
  }

  private automationCaps(): Cap[] {
    return capsOf(this.caps.automation ?? {}, "automation");
  }

  private usage(cap: Cap, now: Date): CapUsage {
    const key = periodKey(cap.period, now);
    let spent = 0;
    let reserved = 0;
    for (const record of this.records) {
      if (cap.repository !== undefined && repositoryOfRun(record) !== cap.repository) continue;
      if (cap.scope === "automation" && record.origin?.kind !== "automation") continue;
      const at = chargedAt(record);
      if (at === undefined || periodKey(cap.period, at) !== key) continue;
      const charge = runCharge(record);
      spent += charge.spent_usd;
      reserved += charge.reserved_usd;
    }
    for (const reservation of this.reservations) {
      if (cap.repository !== undefined && reservation.repository !== cap.repository) continue;
      if (cap.scope === "automation" && reservation.origin.kind !== "automation") continue;
      if (periodKey(cap.period, reservation.at) !== key) continue;
      reserved += reservation.usd;
    }
    return {
      scope: cap.scope,
      ...(cap.repository === undefined ? {} : { repository: cap.repository }),
      period: cap.period,
      period_key: key,
      cap_usd: cap.cap_usd,
      spent_usd: roundUsd(spent),
      reserved_usd: roundUsd(reserved),
      remaining_usd: roundUsd(cap.cap_usd - spent - reserved),
    };
  }
}

interface Cap {
  scope: CapUsage["scope"];
  repository?: string;
  period: BudgetPeriod;
  cap_usd: number;
}

function capsOf(caps: PeriodCaps, scope: Cap["scope"], repository?: string): Cap[] {
  const result: Cap[] = [];
  const base = { scope, ...(repository === undefined ? {} : { repository }) };
  if (caps.daily_usd !== undefined) result.push({ ...base, period: "daily", cap_usd: caps.daily_usd });
  if (caps.monthly_usd !== undefined) result.push({ ...base, period: "monthly", cap_usd: caps.monthly_usd });
  return result;
}

/** `budget_cap reached: daily`, `budget_cap reached: repository monthly (owner/repo)`, joined by "; ". */
export function budgetCapReason(reached: readonly CapUsage[]): string {
  return reached
    .map((usage) => `budget_cap reached: ${capLabel(usage)}`)
    .join("; ");
}

function capLabel(usage: CapUsage): string {
  if (usage.scope === "global") return usage.period;
  if (usage.scope === "automation") return `automation ${usage.period}`;
  return `repository ${usage.period} (${usage.repository})`;
}

/**
 * The ledger dispatch and automations both check against: the host's global and automation caps, and each
 * repository's resolved caps (its declared ones, else the host's for it).
 */
export function budgetLedgerFor(
  budgets: HostBudgets | undefined,
  repositoryCaps: (repository: string) => PeriodCaps,
  records: readonly RunRecord[],
): RecordBudgetLedger {
  const host = budgets ?? { per_repository: {} };
  return new RecordBudgetLedger({
    global: host,
    repository: repositoryCaps,
    ...(host.automation === undefined ? {} : { automation: host.automation }),
  }, records);
}

/**
 * The notification for a cap that holds dispatch. Numbers and names only. The id is the same for one cap within
 * one period, so a notifier that records sent ids tells a human once per cap and period.
 */
export function budgetCapReachedEvent(cap: CapUsage, now: Date): Extract<NotificationEvent, { type: "budget_cap_reached" }> {
  const scope = cap.scope === "repository" ? `repository:${cap.repository}` : cap.scope;
  return {
    type: "budget_cap_reached",
    id: `budget_cap_reached:${scope}:${cap.period}:${cap.period_key}`,
    occurred_at: now.toISOString(),
    period: cap.period,
    period_key: cap.period_key,
    ...(cap.repository === undefined ? {} : { repository: cap.repository }),
    ...(cap.scope === "automation" ? { automation: true as const } : {}),
    cap_usd: cap.cap_usd,
    spent_usd: cap.spent_usd,
    reserved_usd: cap.reserved_usd,
  };
}

/** True when this cap no longer admits a run of the minimum budget. */
export function isCapReached(usage: CapUsage): boolean {
  return usage.remaining_usd < MIN_RUN_BUDGET_USD;
}

export interface SpendingRow {
  key: string;
  runs: number;
  spent_usd: number;
  reserved_usd: number;
}

/**
 * Sums the charge of the runs charged in [since, until), grouped by repository, UTC day, or UTC month. It uses
 * the same attribution as the caps, so a day's row is what the daily cap counted for that day.
 */
export function summarizeSpending(input: {
  records: readonly RunRecord[];
  since: Date;
  until: Date;
  by: "repository" | "day" | "month";
}): { rows: SpendingRow[]; total: SpendingRow } {
  const rows = new Map<string, SpendingRow>();
  const total: SpendingRow = { key: "total", runs: 0, spent_usd: 0, reserved_usd: 0 };
  for (const record of input.records) {
    const at = chargedAt(record);
    if (at === undefined || at.getTime() < input.since.getTime() || at.getTime() >= input.until.getTime()) continue;
    const key = input.by === "repository"
      ? repositoryOfRun(record) ?? "(unknown)"
      : periodKey(input.by === "day" ? "daily" : "monthly", at);
    const row = rows.get(key) ?? { key, runs: 0, spent_usd: 0, reserved_usd: 0 };
    const charge = runCharge(record);
    for (const target of [row, total]) {
      target.runs += 1;
      target.spent_usd = roundUsd(target.spent_usd + charge.spent_usd);
      target.reserved_usd = roundUsd(target.reserved_usd + charge.reserved_usd);
    }
    rows.set(key, row);
  }
  return { rows: [...rows.values()].sort((first, second) => first.key.localeCompare(second.key)), total };
}

/** The ledger reserves a run's remaining budget until the run is terminal; after that it charges only what it spent. */
export function reservesBudget(record: Pick<RunRecord, "state">): boolean {
  return !isTerminal(record.state);
}

function isTerminal(state: RunRecord["state"]): boolean {
  return state === "succeeded" || state === "needs_info" || state === "blocked" || state === "failed" || state === "split_proposed";
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
