import type { CapUsage } from "./budget.js";

/**
 * Dispatch held an Issue because a period cap has too little left. Emitted on every dispatch that is held,
 * so a subscriber dedupes by `key`, which is the same for one cap within one period.
 */
export interface BudgetCapReachedEvent {
  type: "budget_cap_reached";
  key: string;
  occurred_at: string;
  cap: CapUsage;
}

export type ControllerEvent = BudgetCapReachedEvent;

/**
 * Receives controller events (a notifier subscribes here). `emit` must handle its own delivery failures:
 * a rejection fails the tick that emitted it.
 */
export interface ControllerEventSink {
  emit(event: ControllerEvent): Promise<void>;
}

export function budgetCapReachedEvent(cap: CapUsage, now: Date): BudgetCapReachedEvent {
  const scope = cap.scope === "global" ? "global" : `repository:${cap.repository}`;
  return { type: "budget_cap_reached", key: `budget_cap_reached:${scope}:${cap.period}:${cap.period_key}`, occurred_at: now.toISOString(), cap };
}
