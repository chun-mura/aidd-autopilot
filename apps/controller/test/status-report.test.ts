import { describe, expect, it } from "vitest";
import type { RunRecord } from "@aidd-autopilot/core";
import { displayWidth, formatDuration, renderStatusReport, stageProgressOf, truncateDisplay } from "../src/status-report.js";

const now = new Date("2026-11-30T12:00:00Z");

function record(overrides: Partial<RunRecord> & Pick<RunRecord, "run_id" | "state">): RunRecord {
  return {
    state_changed_at: "2026-11-30T11:00:00.000Z",
    attempt: 1,
    workflow: { id: "aidd", version: "1.0.0" },
    runner_image_digest: `sha256:${"a".repeat(64)}`,
    adapter_versions: {},
    ...overrides,
  };
}

function withTask(repository: string, issueNumber: number): { request: NonNullable<RunRecord["request"]> } {
  return { request: { task: { provider: "github", repository, issue_number: issueNumber } } as unknown as NonNullable<RunRecord["request"]> };
}

function render(records: RunRecord[], extra: Partial<Parameters<typeof renderStatusReport>[0]> = {}): string {
  return renderStatusReport({ records, now, gate: undefined, ...extra });
}

describe("renderStatusReport header", () => {
  it("says there is no emergency stop when no marker exists", () => {
    expect(render([])).toContain("緊急停止: なし");
  });

  it("shows the stop time and reason when a marker is in force", () => {
    const text = render([], { emergencyStop: { reason: "token leak", stopped_at: "2026-11-30T09:00:00Z" } });
    expect(text).toContain("緊急停止: 有効");
    expect(text).toContain("2026-11-30T09:00:00Z");
    expect(text).toContain("token leak");
  });

  it("names the refusing gate and its message when dispatch is refused", () => {
    const text = render([], { gate: { gate: "release_config", message: "Production dispatch requires egress allowlist mode" } });
    expect(text).toContain("dispatch: 停止 (release_config)");
    expect(text).toContain("Production dispatch requires egress allowlist mode");
  });

  it("shows the open knowledge pull requests per repository only when knowledge proposals are on", () => {
    expect(render([], { knowledgePullRequests: [{ repository: "o/a", open: 1 }, { repository: "o/b", open: undefined }] }))
      .toContain("知見の PR (open): o/a 1 / o/b 取得できません");
    expect(render([])).not.toContain("知見の PR");
  });

  it("reports the local gates as passed and says the remote gates are not checked", () => {
    const text = render([]);
    expect(text).toContain("dispatch: 通過");
    expect(text).toContain("未確認");
    expect(text).toContain("tick / dry-run");
  });
});

describe("renderStatusReport budgets", () => {
  const usage = {
    scope: "global" as const,
    period: "daily" as const,
    period_key: "2026-11-30",
    cap_usd: 10,
    spent_usd: 9.6,
    reserved_usd: 0.2,
    remaining_usd: 0.2,
  };

  it("prints no budget line when no cap is configured", () => {
    expect(render([])).not.toContain("予算");
  });

  it("shows each cap's spend, reservation, and remainder, and says when a cap holds dispatch", () => {
    const text = render([], {
      budgets: [usage, { ...usage, scope: "repository", repository: "owner/repo", period: "monthly", period_key: "2026-11", cap_usd: 100, spent_usd: 20, reserved_usd: 5, remaining_usd: 75 }],
    });
    expect(text).toContain("予算 daily 2026-11-30: 使用 $9.60 + 予約 $0.20 / 上限 $10.00 (残り $0.20) budget_cap reached: daily");
    expect(text).toContain("予算 owner/repo monthly 2026-11: 使用 $20.00 + 予約 $5.00 / 上限 $100.00 (残り $75.00)\n");
  });
});

describe("renderStatusReport counts", () => {
  it("groups states into running, waiting, needs-info, blocked, failed and done", () => {
    const text = render([
      record({ run_id: "a", state: "starting", ...withTask("owner/repo", 1) }),
      record({ run_id: "b", state: "running", ...withTask("owner/repo", 2) }),
      record({ run_id: "c", state: "collecting", ...withTask("owner/repo", 3) }),
      record({ run_id: "d", state: "queued", ...withTask("owner/repo", 4) }),
      record({ run_id: "e", state: "retry_wait", ...withTask("owner/repo", 5) }),
      record({ run_id: "f", state: "needs_info", ...withTask("owner/repo", 6) }),
      record({ run_id: "g", state: "blocked", ...withTask("owner/repo", 7) }),
      record({ run_id: "h", state: "failed", ...withTask("owner/repo", 8) }),
      record({ run_id: "i", state: "succeeded", ...withTask("owner/repo", 9) }),
      record({ run_id: "j", state: "split_proposed", ...withTask("owner/repo", 10) }),
    ]);
    expect(text).toContain("実行中 3 / 待ち 2 / needs-info 1 / split-proposed 1 / blocked 1 / failed 1 / done 1 (合計 10)");
  });
});

describe("renderStatusReport split proposals", () => {
  it("lists a recent split proposal as waiting for a human, with its trigger and pull request", () => {
    const text = render([record({
      run_id: "run-split",
      state: "split_proposed",
      pull_request_url: "https://github.com/o/r/pull/9",
      result: {
        schema_version: 1,
        run_id: "run-split",
        status: "split_proposed",
        finished_at: "2026-11-30T11:00:00.000Z",
        artifacts: { split_trigger: "size_label" },
      },
      ...withTask("owner/repo", 3),
    })]);

    expect(text).toContain("split_proposed");
    expect(text).toContain("分割 (size_label) https://github.com/o/r/pull/9");
  });
});

describe("renderStatusReport rows", () => {
  it("prints an empty-state line when no run needs attention", () => {
    expect(render([record({ run_id: "old", state: "succeeded", ...withTask("owner/repo", 1) })])).toContain("対象の run はありません");
  });

  it("lists non-terminal runs with repository, issue, state, elapsed time, cost and run id", () => {
    const text = render([
      record({
        run_id: "run-live",
        state: "running",
        started_at: "2026-11-30T11:30:00.000Z",
        consumed_usd: 1.5,
        ...withTask("owner/repo", 32),
      }),
    ]);
    const row = text.split("\n").find((line) => line.includes("run-live"));
    expect(row).toBeDefined();
    expect(row).toContain("owner/repo#32");
    expect(row).toContain("running");
    expect(row).toContain("30m");
    expect(row).toContain("$1.50");
  });

  it("omits succeeded runs and blocked runs older than the recent window", () => {
    const text = render([
      record({ run_id: "run-done", state: "succeeded", ...withTask("owner/repo", 1) }),
      record({ run_id: "run-old-blocked", state: "blocked", state_changed_at: "2026-11-28T11:00:00.000Z", ...withTask("owner/repo", 2) }),
    ]);
    expect(text).not.toContain("run-done");
    expect(text).not.toContain("run-old-blocked");
  });

  it("keeps a blocked run that changed within the recent window and shows its pending reason", () => {
    const text = render([
      record({
        run_id: "run-blocked",
        state: "blocked",
        state_changed_at: "2026-11-30T11:00:00.000Z",
        pending_notice: { kind: "blocked", code: "emergency_stop", message: "Emergency stop: token leak" },
        ...withTask("owner/repo", 3),
      }),
    ]);
    expect(text).toContain("run-blocked");
    expect(text).toContain("Emergency stop: token leak");
  });

  it("shows the block message kept on a delivered block", () => {
    const text = render([record({ run_id: "run-kept", state: "blocked", block_reason: "Runner launch failed: timeout", ...withTask("owner/repo", 8) })]);
    expect(text).toContain("Runner launch failed: timeout");
    expect(text).not.toContain("Issue のコメントを参照");
  });

  it("falls back to the notification error when the block notice was rejected", () => {
    const text = render([
      record({ run_id: "run-rejected", state: "blocked", notification_error: "GitHub rejected the blocked notice", ...withTask("owner/repo", 4) }),
    ]);
    expect(text).toContain("GitHub rejected the blocked notice");
  });

  it("points to the Issue comment when a delivered block has no recorded reason", () => {
    const text = render([record({ run_id: "run-delivered", state: "blocked", ...withTask("owner/repo", 5) })]);
    expect(text).toContain("Issue のコメントを参照");
  });

  it("prints a dash for an unknown cost and task", () => {
    const text = render([record({ run_id: "run-bare", state: "queued" })]);
    const row = text.split("\n").find((line) => line.includes("run-bare"));
    expect(row).toBeDefined();
    expect(row!.startsWith("-")).toBe(true);
    expect(row).not.toContain("$");
  });

  it("truncates a long reason by display width and keeps the row on one line", () => {
    const longReason = "理由".repeat(60);
    const text = render([record({ run_id: "run-long", state: "blocked", pending_notice: { kind: "blocked", code: "reconcile_failed", message: longReason }, ...withTask("owner/repo", 6) })]);
    const row = text.split("\n").find((line) => line.includes("run-long"));
    expect(row).toContain("…");
    expect(row).not.toContain(longReason);
  });
});

describe("renderStatusReport stage", () => {
  const live = record({ run_id: "run-live", state: "running", started_at: "2026-11-10T00:00:00.000Z", ...withTask("owner/repo", 32) });

  it("puts a stage and stage-elapsed column in the header", () => {
    const header = render([live]).split("\n").find((line) => line.startsWith("対象"));
    expect(header).toMatch(/^対象\s+状態\s+stage\s+stage 経過\s+経過\s+消費額\s+run\s+理由$/);
  });

  it("shows a live run's stage and how long it has been in that stage", () => {
    const text = render([live], { progress: new Map([["run-live", { stage: "agent", started_at: "2026-11-30T11:48:00.000Z" }]]) });
    const row = text.split("\n").find((line) => line.includes("run-live"));
    expect(row).toMatch(/running\s+agent\s+12m\s+20d12h/);
  });

  it("shows unknown for a live run without readable progress, and a dash for runs that are not live", () => {
    const text = render([
      live,
      record({ run_id: "run-queued", state: "queued", ...withTask("owner/repo", 1) }),
      record({ run_id: "run-blocked", state: "blocked", ...withTask("owner/repo", 2) }),
    ], { progress: new Map([["run-queued", { stage: "agent", started_at: "2026-11-30T11:48:00.000Z" }]]) });
    const row = (runId: string) => text.split("\n").find((line) => line.includes(runId));
    expect(row("run-live")).toMatch(/running\s+不明\s+不明\s+/);
    expect(row("run-queued")).toMatch(/queued\s+-\s+-\s+/);
    expect(row("run-blocked")).toMatch(/blocked\s+-\s+-\s+/);
  });

  it("gives JSON the same stage and elapsed seconds, null for unknown, and nothing for runs that are not live", () => {
    const progress = new Map([["run-live", { stage: "ingest", started_at: "2026-11-30T11:58:30.000Z" }]]);
    expect(stageProgressOf(live, progress, now)).toEqual({ stage: "ingest", stage_started_at: "2026-11-30T11:58:30.000Z", stage_elapsed_seconds: 90 });
    expect(stageProgressOf(live, new Map(), now)).toBeNull();
    expect(stageProgressOf(record({ run_id: "run-live", state: "succeeded" }), progress, now)).toBeUndefined();
    // A start in the future (clock change) never shows a negative time.
    expect(stageProgressOf(live, new Map([["run-live", { stage: "agent", started_at: "2026-11-30T13:00:00.000Z" }]]), now))
      .toMatchObject({ stage_elapsed_seconds: 0 });
  });
});

describe("formatDuration", () => {
  it("formats seconds, minutes, hours and days", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(12 * 60_000)).toBe("12m");
    expect(formatDuration((65 + 60) * 60_000)).toBe("2h05m");
    expect(formatDuration((2 * 24 * 60 + 3 * 60) * 60_000)).toBe("2d03h");
  });
});

describe("display helpers", () => {
  it("counts full-width characters as two columns", () => {
    expect(displayWidth("ab")).toBe(2);
    expect(displayWidth("理由")).toBe(4);
  });

  it("truncates to a display width and marks the cut", () => {
    expect(truncateDisplay("abcdef", 4)).toBe("abc…");
    expect(truncateDisplay("abc", 4)).toBe("abc");
    expect(displayWidth(truncateDisplay("理由理由理由", 5))).toBeLessThanOrEqual(5);
  });
});

describe("renderStatusReport follow-ups", () => {
  const followUp = (runId: string, state: RunRecord["state"]): RunRecord => record({
    run_id: runId,
    state,
    kind: "follow_up",
    follow_up: { pull_request: { number: 12, url: "u" }, origin_run_id: "run-1", head_sha: "a".repeat(40), trigger: { event_ids: [], review_ids: [] } },
    ...withTask("owner/repo", 7),
  });

  it("counts follow-ups, names halted pull requests, and shows a follow-up's pull request as its target", () => {
    const text = render([followUp("run-2", "running"), followUp("run-3", "succeeded")], {
      haltedPullRequests: [{ repository: "owner/repo", number: 9, reason: "max_runs" }],
    });

    expect(text).toContain("follow-up: 実行中・待ち 1 / 合計 2 / 止まった PR: owner/repo#9 (max_runs)");
    expect(text).toContain("owner/repo PR #12");
  });

  it("prints no follow-up line when there is nothing to report", () => {
    expect(render([record({ run_id: "run-1", state: "running", ...withTask("owner/repo", 1) })])).not.toContain("follow-up:");
  });
});
