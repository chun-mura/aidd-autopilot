import { describe, expect, it } from "vitest";
import { transition, type RunRecord } from "../src/index.js";

const now = new Date("2026-07-31T00:00:00.000Z");

function makeRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: "run-1",
    state: "queued",
    state_changed_at: "2026-07-30T00:00:00.000Z",
    attempt: 0,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:runner",
    adapter_versions: { issue: "1", runner: "1" },
    ...overrides,
  };
}

describe("transition", () => {
  it.each([
    ["queued", { type: "launch_requested" }, "starting"],
    ["starting", { type: "runner_started" }, "running"],
    ["starting", { type: "launch_recovery_failed" }, "blocked"],
    ["running", { type: "collection_requested" }, "collecting"],
    ["collecting", { type: "result_received", status: "succeeded" }, "succeeded"],
    ["collecting", { type: "result_received", status: "needs_info" }, "needs_info"],
    ["collecting", { type: "result_received", status: "blocked" }, "blocked"],
    ["collecting", { type: "result_received", status: "failed" }, "failed"],
    ["collecting", { type: "result_received", status: "split_proposed" }, "split_proposed"],
  ] as const)("moves %s to %s", (state, event, expectedState) => {
    const result = transition(makeRecord({ state }), event, now);

    expect(result.state).toBe(expectedState);
    expect(result.state_changed_at).toBe(now.toISOString());
  });

  it("moves a retryable failure to retry_wait and increments the attempt", () => {
    const result = transition(makeRecord({ state: "running", attempt: 2 }), { type: "retryable_failure" }, now);

    expect(result).toMatchObject({ state: "retry_wait", attempt: 3 });
  });

  it("allows a retry wait to request another launch", () => {
    expect(transition(makeRecord({ state: "retry_wait", attempt: 1 }), { type: "launch_requested" }, now).state).toBe("starting");
  });

  it("rejects an event that is invalid for the current state", () => {
    expect(() => transition(makeRecord({ state: "queued" }), { type: "runner_started" }, now)).toThrow("Invalid transition");
  });

  it.each(["blocked", "split_proposed"] as const)("rejects a transition from the terminal state %s", (state) => {
    expect(() => transition(makeRecord({ state }), { type: "launch_requested" }, now)).toThrow("terminal");
  });
});
