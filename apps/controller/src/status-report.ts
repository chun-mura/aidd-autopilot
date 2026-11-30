import {
  budgetCapReason,
  isCapReached,
  isTerminalFire,
  type AutomationState,
  type CapUsage,
  type FireRecord,
  type RunRecord,
  type RunState,
} from "@aidd-autopilot/core";
import type { EmergencyStopMarker } from "./emergency-stop.js";

/** A dispatch gate that refuses new runs, as the first failing gate reports it. Undefined means every checked gate passed. */
export interface RefusedGate {
  gate: string;
  message: string;
}

export interface StatusReportInput {
  records: readonly RunRecord[];
  now: Date;
  emergencyStop?: EmergencyStopMarker | undefined;
  gate: RefusedGate | undefined;
  /** Open autopilot pull requests whose follow-ups stopped at a cap or a head mismatch. */
  haltedPullRequests?: ReadonlyArray<{ repository: string; number: number; reason: string }>;
  /** Every configured period cap, as of now. Empty or absent: no caps. */
  budgets?: readonly CapUsage[];
  /** What the controller remembers about each automation, and its fire records. Absent: none. */
  automations?: { states: readonly AutomationState[]; fires: readonly FireRecord[] };
  /** Open aidd:knowledge pull requests per repository; `open` is undefined when GitHub could not be asked. Absent: knowledge proposals are off. */
  knowledgePullRequests?: ReadonlyArray<{ repository: string; open: number | undefined }>;
  /** The stage each live run's runner parent last started, by run id. A live run without an entry shows as unknown. */
  progress?: ReadonlyMap<string, StageProgress>;
}

/** What the runner parent recorded when it started a stage container (see readRunProgress). */
export interface StageProgress {
  stage: string;
  started_at: string;
}

/** The stage view `status --json` adds to a live run: null when the progress is unknown. */
export interface StageProgressView {
  stage: string;
  stage_started_at: string;
  stage_elapsed_seconds: number;
}

const LIVE_STATES: ReadonlySet<RunState> = new Set(["starting", "running", "collecting"]);
const UNKNOWN = "不明";

/** True while a runner may be executing stages for the run. Only these runs have a stage. */
export function isLiveRun(record: Pick<RunRecord, "state">): boolean {
  return LIVE_STATES.has(record.state);
}

/** A live run's stage and time in it, null when its progress is unknown, undefined when the run is not live. */
export function stageProgressOf(
  record: Pick<RunRecord, "run_id" | "state">,
  progress: ReadonlyMap<string, StageProgress> | undefined,
  now: Date,
): StageProgressView | null | undefined {
  if (!isLiveRun(record)) return undefined;
  const entry = progress?.get(record.run_id);
  if (entry === undefined) return null;
  const startedAt = Date.parse(entry.started_at);
  if (Number.isNaN(startedAt)) return null;
  return {
    stage: entry.stage,
    stage_started_at: entry.started_at,
    stage_elapsed_seconds: Math.max(0, Math.floor((now.getTime() - startedAt) / 1000)),
  };
}

/** Terminal runs that still need a human look are listed for this long after they change state. */
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

const TERMINAL_STATES: ReadonlySet<RunState> = new Set(["succeeded", "needs_info", "blocked", "failed", "split_proposed"]);
const ATTENTION_TERMINAL_STATES: ReadonlySet<RunState> = new Set(["needs_info", "blocked", "failed", "split_proposed"]);
const REASON_WIDTH = 50;
const NOT_RECORDED = "-";

const WIDE_CHARACTER = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u;

/** Counts runs by the group a human reads them in. Collecting and starting count as running. */
export function countByGroup(
  records: readonly RunRecord[],
): Record<"running" | "waiting" | "needs_info" | "split_proposed" | "blocked" | "failed" | "done", number> {
  const counts = { running: 0, waiting: 0, needs_info: 0, split_proposed: 0, blocked: 0, failed: 0, done: 0 };
  for (const record of records) {
    switch (record.state) {
      case "starting":
      case "running":
      case "collecting":
        counts.running += 1;
        break;
      case "queued":
      case "retry_wait":
        counts.waiting += 1;
        break;
      case "needs_info":
        counts.needs_info += 1;
        break;
      case "split_proposed":
        counts.split_proposed += 1;
        break;
      case "blocked":
        counts.blocked += 1;
        break;
      case "failed":
        counts.failed += 1;
        break;
      case "succeeded":
        counts.done += 1;
        break;
    }
  }
  return counts;
}

/** Runs that are still going, plus terminal runs that need attention and changed within the recent window. */
function attentionRecords(records: readonly RunRecord[], now: Date): RunRecord[] {
  return records.filter((record) => {
    if (!TERMINAL_STATES.has(record.state)) return true;
    if (!ATTENTION_TERMINAL_STATES.has(record.state)) return false;
    return now.getTime() - Date.parse(record.state_changed_at) <= RECENT_WINDOW_MS;
  });
}

/** Elapsed time from the start to now (live runs) or to the last state change (terminal runs). */
function elapsedOf(record: RunRecord, now: Date): string {
  const start = Date.parse(record.started_at ?? record.state_changed_at);
  const end = TERMINAL_STATES.has(record.state) ? Date.parse(record.state_changed_at) : now.getTime();
  return formatDuration(Math.max(0, end - start));
}

/** The Issue an Issue run works on, or the pull request a follow-up adds to. */
function targetOf(record: RunRecord): string {
  if (record.request === undefined) return NOT_RECORDED;
  const repository = record.request.task.repository;
  return record.follow_up === undefined
    ? `${repository}#${record.request.task.issue_number}`
    : `${repository} PR #${record.follow_up.pull_request.number}`;
}

function reasonOf(record: RunRecord): string {
  if (record.pending_notice !== undefined) return record.pending_notice.message;
  if (record.block_reason !== undefined) return record.block_reason;
  if (record.notification_error !== undefined) return record.notification_error;
  if (record.state === "blocked") return "(記録なし。Issue のコメントを参照)";
  if (record.state === "split_proposed") {
    return `分割 (${record.result?.artifacts.split_trigger ?? NOT_RECORDED}) ${record.pull_request_url ?? ""}`.trimEnd();
  }
  return NOT_RECORDED;
}

/** Formats a duration as the largest two units: 45s, 12m, 2h05m, 2d03h. */
export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h${pad2(totalMinutes % 60)}m`;
  return `${Math.floor(totalHours / 24)}d${pad2(totalHours % 24)}h`;
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

/** Terminal columns a string occupies: full-width characters take two, everything else one. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) width += WIDE_CHARACTER.test(character) ? 2 : 1;
  return width;
}

/** Cuts text to at most `width` terminal columns, ending with an ellipsis when it was cut. */
export function truncateDisplay(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  let result = "";
  let used = 0;
  for (const character of text) {
    const next = WIDE_CHARACTER.test(character) ? 2 : 1;
    if (used + next > width - 1) break;
    result += character;
    used += next;
  }
  return `${result}…`;
}

function padDisplay(text: string, width: number): string {
  return `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`;
}

function renderTable(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => displayWidth(row[column]!))));
  return rows.map((row) => row
    .map((cell, column) => (column === row.length - 1 ? cell : padDisplay(cell, widths[column]!)))
    .join("  ")
    .trimEnd());
}

/**
 * One cap: what runs charged to this period consumed and may still spend. The repository's own narrower cap
 * from its config file is applied at dispatch and is not shown here (status does not read GitHub).
 */
function budgetLine(usage: CapUsage): string {
  const label = usage.scope === "global" ? usage.period : usage.scope === "automation" ? `automation ${usage.period}` : `${usage.repository} ${usage.period}`;
  const line = `予算 ${label} ${usage.period_key}: 使用 ${dollars(usage.spent_usd)} + 予約 ${dollars(usage.reserved_usd)} / 上限 ${dollars(usage.cap_usd)} (残り ${dollars(Math.max(0, usage.remaining_usd))})`;
  return isCapReached(usage) ? `${line} ${budgetCapReason([usage])}` : line;
}

/**
 * One line per automation: its last fire and what became of it, and its latest discard. Then one line per
 * fire still in progress, which holds a slot.
 */
function automationLines(automations: StatusReportInput["automations"]): string[] {
  if (automations === undefined) return [];
  const lines: string[] = [];
  const byId = new Map(automations.fires.map((fire) => [fire.fire_id, fire]));
  for (const state of automations.states) {
    const fire = state.last_fire === undefined ? undefined : byId.get(state.last_fire.fire_id);
    const last = state.last_fire === undefined
      ? "起動なし"
      : `最後の起動 ${state.last_fire.at} (${fire === undefined ? "記録なし" : `${fire.state}${fire.issue_number === undefined ? "" : ` #${fire.issue_number}`}`})`;
    const discarded = state.discarded.at(-1);
    const discard = discarded === undefined ? "" : ` / 捨てた起動 ${state.discarded.length} 件 (最新 ${discarded.reason} ${discarded.at})`;
    lines.push(`automation ${state.repository}:${state.automation_id}: ${last}${discard}`);
  }
  for (const fire of automations.fires.filter((candidate) => !isTerminalFire(candidate.state))) {
    lines.push(`automation fire ${fire.fire_id} (${fire.repository}:${fire.automation_id}): ${fire.state}`);
  }
  return lines;
}

function dollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** Renders the human-readable `controller status` output: gate header, state counts, then one row per run needing attention. */
export function renderStatusReport(input: StatusReportInput): string {
  const lines: string[] = [];
  const { emergencyStop, gate } = input;
  lines.push(emergencyStop === undefined
    ? "緊急停止: なし"
    : `緊急停止: 有効 (${emergencyStop.stopped_at} から): ${emergencyStop.reason}`);
  lines.push(gate === undefined
    ? "dispatch: 通過 (ローカルゲートのみ確認。リポジトリ workspace と GitHub 側のゲートは未確認。tick / dry-run で確認)"
    : `dispatch: 停止 (${gate.gate}) ${gate.message}`);
  for (const usage of input.budgets ?? []) lines.push(budgetLine(usage));
  lines.push(...automationLines(input.automations));
  if (input.knowledgePullRequests !== undefined) {
    lines.push(`知見の PR (open): ${input.knowledgePullRequests.map(({ repository, open }) => `${repository} ${open ?? "取得できません"}`).join(" / ")}`);
  }

  const counts = countByGroup(input.records);
  const total = input.records.length;
  lines.push("");
  lines.push(`実行中 ${counts.running} / 待ち ${counts.waiting} / needs-info ${counts.needs_info} / split-proposed ${counts.split_proposed} / blocked ${counts.blocked} / failed ${counts.failed} / done ${counts.done} (合計 ${total})`);
  const followUps = input.records.filter((record) => record.kind === "follow_up");
  const halted = input.haltedPullRequests ?? [];
  if (followUps.length > 0 || halted.length > 0) {
    const unfinished = followUps.filter((record) => !TERMINAL_STATES.has(record.state)).length;
    const haltedText = halted.length === 0
      ? "なし"
      : halted.map((pullRequest) => `${pullRequest.repository}#${pullRequest.number} (${pullRequest.reason})`).join(", ");
    lines.push(`follow-up: 実行中・待ち ${unfinished} / 合計 ${followUps.length} / 止まった PR: ${haltedText}`);
  }
  lines.push("");

  const rows = attentionRecords(input.records, input.now);
  if (rows.length === 0) {
    lines.push("対象の run はありません");
    return `${lines.join("\n")}\n`;
  }
  const table: string[][] = [["対象", "状態", "stage", "stage 経過", "経過", "消費額", "run", "理由"]];
  for (const record of rows) {
    const stage = stageProgressOf(record, input.progress, input.now);
    table.push([
      targetOf(record),
      record.state,
      stage === undefined ? NOT_RECORDED : stage === null ? UNKNOWN : stage.stage,
      stage === undefined ? NOT_RECORDED : stage === null ? UNKNOWN : formatDuration(stage.stage_elapsed_seconds * 1000),
      elapsedOf(record, input.now),
      record.consumed_usd === undefined ? NOT_RECORDED : `$${record.consumed_usd.toFixed(2)}`,
      record.run_id,
      truncateDisplay(reasonOf(record), REASON_WIDTH),
    ]);
  }
  lines.push(...renderTable(table));
  return `${lines.join("\n")}\n`;
}
