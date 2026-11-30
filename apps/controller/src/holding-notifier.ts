import type { NotificationEvent, Notifier } from "@aidd-autopilot/core";

/** How long a release waits for the held events in total. The webhook's own timeouts end the rest later. */
const DEFAULT_RELEASE_BUDGET_MS = 15_000;

/**
 * Passes events to a notifier, except while held. `controller stop` holds it for the whole stop, so a slow or
 * dead webhook never delays removing containers or finalizing runs, then releases the held events at the end.
 */
export class HoldingNotifier implements Notifier {
  private held: NotificationEvent[] | undefined;

  constructor(private readonly inner: Notifier, private readonly releaseBudgetMs = DEFAULT_RELEASE_BUDGET_MS) {}

  async notify(event: NotificationEvent): Promise<void> {
    if (this.held !== undefined) {
      this.held.push(event);
      return;
    }
    await this.inner.notify(event);
  }

  hold(): void {
    this.held ??= [];
  }

  /**
   * Sends the held events and `extra` in parallel and stops holding. Returns after all were sent or after the
   * budget, whichever comes first, so the total wait is bounded however many events were held.
   */
  async release(extra: readonly NotificationEvent[] = []): Promise<void> {
    const events = [...(this.held ?? []), ...extra];
    this.held = undefined;
    if (events.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolveBudget) => { timer = setTimeout(resolveBudget, this.releaseBudgetMs); });
    try {
      await Promise.race([Promise.allSettled(events.map((event) => this.inner.notify(event))), budget]);
    } finally {
      clearTimeout(timer);
    }
  }
}
