import { type RunEvent, validateHarnessVerification } from "@aidd-autopilot/contracts";
import type { RunRecord, RunState } from "@aidd-autopilot/core";

// Aggregates RunRecords (and their verified events) over a time window for `controller report`.
// The output is meant to be shared and fed to aidd eval, so it carries only numbers, codes, repository
// names, issue numbers, and run ids. Every string that reaches the report passes one of the pattern
// checks below; anything else is replaced, so free text (Issue bodies, PR bodies, rationale, block
// messages, event details) has no path into it.

export interface ReportRun {
  record: RunRecord;
  /** Events of every execution, read from verified artifact directories. */
  events?: readonly RunEvent[];
  /** True when a terminal run's events could not be read from a verified artifact directory. */
  eventsUnavailable?: boolean;
}

export interface ReportOptions {
  since: Date;
  until: Date;
  format: "markdown" | "json";
}

export interface PhaseStats {
  started: number;
  completed: number;
  incomplete: number;
  total_ms: number;
  mean_ms: number;
  max_ms: number;
}

export interface AttentionRun {
  run_id: string;
  repository: string;
  issue_number: number | null;
  state: RunState;
  failure_code: string | null;
  consumed_usd: number | null;
}

export interface RunReport {
  schema_version: 1;
  window: { since: string; until: string; basis: "state_changed_at" };
  runs: { total: number; by_state: Record<RunState, number> };
  outcomes: { blocked_by_code: Record<string, number>; failed_by_code: Record<string, number> };
  cost: { total_usd: number; by_repository: Record<string, { runs: number; usd: number }> };
  retries: { retried_runs: number; extra_executions: number };
  verification: { runs: number; attempts: Record<string, number>; failed: number };
  needs_info: { runs: number; issues: number };
  review: {
    runs: number;
    findings: number;
    fixed: number;
    deferred: number;
    rejected: number;
    ratios: { fixed: number; deferred: number; rejected: number };
  };
  phases: Record<string, PhaseStats>;
  egress: { runs_recorded: number; denied_total: number; runs_with_denials: number };
  events: { runs_read: number; runs_unavailable: number };
  attention: AttentionRun[];
}

const RUN_STATES: readonly RunState[] = ["queued", "starting", "running", "retry_wait", "collecting", "succeeded", "needs_info", "blocked", "failed", "split_proposed"];
const TERMINAL_STATES: ReadonlySet<RunState> = new Set(["succeeded", "needs_info", "blocked", "failed", "split_proposed"]);
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const PHASE = /^[a-z][a-z0-9-]{0,63}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const VERIFY_ARTIFACT = /^verify-(\d+)$/;
const DURATION = /^(\d+)([dh])$/;
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const INVALID = "(invalid)";
const UNKNOWN_REPOSITORY = "(unknown)";
/** A blocked run without a verified result: the controller blocked it (artifact check, retry limit, budget, stop). */
const CONTROLLER_BLOCKED = "controller_blocked";
const NO_CODE = "no_code";

/** Parses `--since <ISO date | Nd | Nh> [--until <ISO date>] [--format markdown|json]`. Undefined for anything else. */
export function parseReportArguments(arguments_: readonly string[], now: Date): ReportOptions | undefined {
  let since: Date | undefined;
  let until = now;
  let format: ReportOptions["format"] = "markdown";
  const seen = new Set<string>();
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index]!;
    const value = arguments_[index + 1];
    if (value === undefined || seen.has(flag)) return undefined;
    seen.add(flag);
    if (flag === "--since") {
      since = parseInstant(value, now);
      if (since === undefined) return undefined;
    } else if (flag === "--until") {
      const parsed = parseInstant(value, now);
      if (parsed === undefined) return undefined;
      until = parsed;
    } else if (flag === "--format" && (value === "markdown" || value === "json")) {
      format = value;
    } else {
      return undefined;
    }
  }
  if (since === undefined || since.getTime() >= until.getTime()) return undefined;
  return { since, until, format };
}

/** Reads `<ISO date | Nd | Nh>`. A date or date-time without an offset is UTC. Undefined when it is not one. */
export function parseInstant(value: string, now: Date): Date | undefined {
  const duration = DURATION.exec(value);
  if (duration !== null) {
    const unitMs = duration[2] === "d" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
    const instant = new Date(now.getTime() - Number(duration[1]) * unitMs);
    return Number.isNaN(instant.getTime()) ? undefined : instant;
  }
  if (!ISO_DATE.test(value)) return undefined;
  // A date or date-time without an offset is read as UTC, so the window does not move with the host time zone.
  const hasOffset = OFFSET.test(value);
  const parsed = new Date(value.length === 10 ? `${value}T00:00:00Z` : hasOffset ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  // Date rolls 2026-02-30 over to March; refuse a calendar date that does not exist, whatever the offset.
  const [year, month, day] = value.slice(0, 10).split("-").map(Number) as [number, number, number];
  if (new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== value.slice(0, 10)) return undefined;
  return parsed;
}

/** True when the run's last state change falls in [since, until). */
export function inReportWindow(record: Pick<RunRecord, "state_changed_at">, since: Date, until: Date): boolean {
  const changedAt = Date.parse(record.state_changed_at);
  return !Number.isNaN(changedAt) && changedAt >= since.getTime() && changedAt < until.getTime();
}

export function isTerminalRunState(state: RunState): boolean {
  return TERMINAL_STATES.has(state);
}

export function buildRunReport(input: { runs: readonly ReportRun[]; since: Date; until: Date }): RunReport {
  const report: RunReport = {
    schema_version: 1,
    window: { since: input.since.toISOString(), until: input.until.toISOString(), basis: "state_changed_at" },
    runs: { total: 0, by_state: Object.fromEntries(RUN_STATES.map((state) => [state, 0])) as Record<RunState, number> },
    outcomes: { blocked_by_code: {}, failed_by_code: {} },
    cost: { total_usd: 0, by_repository: {} },
    retries: { retried_runs: 0, extra_executions: 0 },
    verification: { runs: 0, attempts: {}, failed: 0 },
    needs_info: { runs: 0, issues: 0 },
    review: { runs: 0, findings: 0, fixed: 0, deferred: 0, rejected: 0, ratios: { fixed: 0, deferred: 0, rejected: 0 } },
    phases: {},
    egress: { runs_recorded: 0, denied_total: 0, runs_with_denials: 0 },
    events: { runs_read: 0, runs_unavailable: 0 },
    attention: [],
  };
  const needsInfoIssues = new Set<string>();
  const phaseDurations = new Map<string, number[]>();

  for (const run of input.runs) {
    const { record } = run;
    if (!RUN_STATES.includes(record.state) || !inReportWindow(record, input.since, input.until)) continue;
    report.runs.total += 1;
    report.runs.by_state[record.state] += 1;
    const repository = repositoryOf(record);
    const issueNumber = issueNumberOf(record);
    const artifacts = artifactsOf(record);
    const failureCode = failureCodeOf(record, artifacts);

    if (record.state === "blocked") increment(report.outcomes.blocked_by_code, failureCode ?? CONTROLLER_BLOCKED);
    if (record.state === "failed") increment(report.outcomes.failed_by_code, failureCode ?? NO_CODE);

    const usd = finiteNonNegative(record.consumed_usd);
    const perRepository = report.cost.by_repository[repository] ?? { runs: 0, usd: 0 };
    perRepository.runs += 1;
    perRepository.usd = roundUsd(perRepository.usd + (usd ?? 0));
    report.cost.by_repository[repository] = perRepository;
    report.cost.total_usd = roundUsd(report.cost.total_usd + (usd ?? 0));

    const executions = Array.isArray(record.execution_ids) ? record.execution_ids.length : 1;
    if (executions > 1) {
      report.retries.retried_runs += 1;
      report.retries.extra_executions += executions - 1;
    }

    // A run with declared verify commands has no verify-N artifacts; its attempts are the harness runs.
    const verifyAttempts = Object.keys(artifacts).filter((name) => VERIFY_ARTIFACT.test(name)).length
      || harnessAttempts(artifacts.harness_verification);
    if (verifyAttempts > 0) {
      report.verification.runs += 1;
      increment(report.verification.attempts, String(verifyAttempts));
    }
    if (failureCode === "verification_failed") report.verification.failed += 1;

    if (record.state === "needs_info") {
      report.needs_info.runs += 1;
      needsInfoIssues.add(`${repository}#${issueNumber ?? INVALID}`);
    }

    const dispositions = reviewDispositions(artifacts.review);
    if (dispositions !== undefined) {
      report.review.runs += 1;
      for (const status of dispositions) {
        report.review.findings += 1;
        report.review[status] += 1;
      }
    }

    const denied = finiteNonNegative((record as { egress_denied_count?: unknown }).egress_denied_count);
    if (denied !== undefined) {
      report.egress.runs_recorded += 1;
      report.egress.denied_total += denied;
      if (denied > 0) report.egress.runs_with_denials += 1;
    }

    if (run.events !== undefined) {
      report.events.runs_read += 1;
      collectPhases(run.events, report.phases, phaseDurations);
    } else if (run.eventsUnavailable === true) {
      report.events.runs_unavailable += 1;
    }

    if (record.state === "blocked" || record.state === "failed") {
      report.attention.push({
        run_id: RUN_ID.test(record.run_id) ? record.run_id : INVALID,
        repository,
        issue_number: issueNumber,
        state: record.state,
        failure_code: failureCode ?? (record.state === "blocked" ? CONTROLLER_BLOCKED : null),
        consumed_usd: usd ?? null,
      });
    }
  }

  report.needs_info.issues = needsInfoIssues.size;
  const findings = report.review.findings;
  if (findings > 0) {
    report.review.ratios = {
      fixed: ratio(report.review.fixed, findings),
      deferred: ratio(report.review.deferred, findings),
      rejected: ratio(report.review.rejected, findings),
    };
  }
  for (const [phase, durations] of phaseDurations) {
    const stats = report.phases[phase]!;
    stats.total_ms = durations.reduce((sum, value) => sum + value, 0);
    stats.mean_ms = durations.length === 0 ? 0 : Math.round(stats.total_ms / durations.length);
    stats.max_ms = durations.length === 0 ? 0 : Math.max(...durations);
  }
  return report;
}

/** Pairs each phase_started with the next phase_completed of the same phase, per execution. Numbered phases (verify-2) group under their base name. */
function collectPhases(events: readonly RunEvent[], phases: Record<string, PhaseStats>, durations: Map<string, number[]>): void {
  // Open phases of the current execution, keyed by the phase as emitted; the value holds its group and start time.
  const open = new Map<string, { group: string; at: number }>();
  const closeExecution = (): void => {
    for (const { group } of open.values()) phaseStats(phases, durations, group).incomplete += 1;
    open.clear();
  };
  let execution: string | undefined;
  for (const event of events) {
    if (event.run_id !== execution) {
      closeExecution();
      execution = event.run_id;
    }
    if (event.phase === undefined || (event.type !== "phase_started" && event.type !== "phase_completed")) continue;
    const valid = PHASE.test(event.phase);
    const name = valid ? event.phase : "invalid_phase";
    const group = valid ? event.phase.replace(/-\d+$/, "") : name;
    const at = Date.parse(event.occurred_at);
    const stats = phaseStats(phases, durations, group);
    if (event.type === "phase_started") {
      stats.started += 1;
      if (open.has(name)) stats.incomplete += 1;
      open.set(name, { group, at });
      continue;
    }
    const started = open.get(name);
    if (started === undefined) continue;
    open.delete(name);
    stats.completed += 1;
    if (!Number.isNaN(at) && !Number.isNaN(started.at)) durations.get(group)!.push(Math.max(0, at - started.at));
  }
  closeExecution();
}

function phaseStats(phases: Record<string, PhaseStats>, durations: Map<string, number[]>, phase: string): PhaseStats {
  let stats = phases[phase];
  if (stats === undefined) {
    stats = { started: 0, completed: 0, incomplete: 0, total_ms: 0, mean_ms: 0, max_ms: 0 };
    phases[phase] = stats;
    durations.set(phase, []);
  }
  return stats;
}

function artifactsOf(record: RunRecord): Record<string, unknown> {
  const artifacts = (record.result as { artifacts?: unknown } | undefined)?.artifacts;
  return typeof artifacts === "object" && artifacts !== null && !Array.isArray(artifacts) ? artifacts as Record<string, unknown> : {};
}

function failureCodeOf(record: RunRecord, artifacts: Record<string, unknown>): string | undefined {
  if (record.result === undefined) return undefined;
  const code = artifacts.failure_code;
  if (code === undefined) return undefined;
  return typeof code === "string" && CODE.test(code) ? code : "invalid_code";
}

function repositoryOf(record: RunRecord): string {
  const repository = (record.request as { task?: { repository?: unknown } } | undefined)?.task?.repository;
  if (repository === undefined) return UNKNOWN_REPOSITORY;
  return typeof repository === "string" && REPOSITORY.test(repository) ? repository : INVALID;
}

function issueNumberOf(record: RunRecord): number | null {
  const issue = (record.request as { task?: { issue_number?: unknown } } | undefined)?.task?.issue_number;
  return typeof issue === "number" && Number.isSafeInteger(issue) && issue > 0 ? issue : null;
}

/** Only the status of each finding is read; finding ids, evidence, and rationale never leave this function. */
function harnessAttempts(value: unknown): number {
  if (typeof value !== "string") return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return 0;
  }
  const validated = validateHarnessVerification(parsed);
  return validated.ok ? validated.value.runs.length : 0;
}

function reviewDispositions(value: unknown): Array<"fixed" | "deferred" | "rejected"> | undefined {
  if (typeof value !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const statuses: Array<"fixed" | "deferred" | "rejected"> = [];
  for (const finding of parsed) {
    const status = typeof finding === "object" && finding !== null ? (finding as { status?: unknown }).status : undefined;
    if (status === "fixed" || status === "deferred" || status === "rejected") statuses.push(status);
  }
  return statuses;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function ratio(part: number, whole: number): number {
  return Math.round((part / whole) * 1000) / 1000;
}

/** Renders the report as Markdown for a human or for pasting into aidd eval. */
export function renderRunReportMarkdown(report: RunReport): string {
  const lines: string[] = [];
  lines.push("# run レポート", "");
  lines.push(`期間: ${report.window.since} 〜 ${report.window.until} (最後の状態変更の時刻で判定)`, "");

  lines.push("## 状態別の件数", "");
  lines.push(...table(["状態", "件数"], RUN_STATES.map((state) => [state, String(report.runs.by_state[state])])));
  lines.push(`| 合計 | ${report.runs.total} |`, "");

  lines.push("## blocked の理由", "");
  lines.push(...countTable("failure_code", report.outcomes.blocked_by_code), "");
  lines.push("## failed の理由", "");
  lines.push(...countTable("failure_code", report.outcomes.failed_by_code), "");

  lines.push("## 費用", "");
  lines.push(`合計: ${usd(report.cost.total_usd)}`, "");
  const repositories = Object.entries(report.cost.by_repository).sort(([left], [right]) => left.localeCompare(right));
  lines.push(...(repositories.length === 0
    ? ["(なし)"]
    : table(["リポジトリ", "run", "消費額"], repositories.map(([name, value]) => [name, String(value.runs), usd(value.usd)]))));
  lines.push("", "phase ごとの費用は記録されていません (workflow は run 全体の消費額だけを返す)。", "");

  lines.push("## phase ごとの所要時間", "");
  const phases = Object.entries(report.phases).sort(([left], [right]) => left.localeCompare(right));
  lines.push(...(phases.length === 0
    ? ["(なし)"]
    : table(["phase", "開始", "完了", "未完了", "合計", "平均", "最大"], phases.map(([phase, stats]) => [
      phase, String(stats.started), String(stats.completed), String(stats.incomplete),
      seconds(stats.total_ms), seconds(stats.mean_ms), seconds(stats.max_ms),
    ]))));
  lines.push("", `events を読めた run: ${report.events.runs_read} / 読めなかった run: ${report.events.runs_unavailable}`, "");

  lines.push("## verify", "");
  lines.push(`verify を実行した run: ${report.verification.runs} / verification_failed: ${report.verification.failed}`, "");
  lines.push(...countTable("試行回数", report.verification.attempts), "");

  lines.push("## retry と needs-info", "");
  lines.push(`retry した run: ${report.retries.retried_runs} (追加の実行 ${report.retries.extra_executions})`);
  lines.push(`needs-info の run: ${report.needs_info.runs} (Issue ${report.needs_info.issues} 件)`, "");

  lines.push("## review 指摘の扱い", "");
  const review = report.review;
  lines.push(`review を終えた run: ${review.runs} / 指摘: ${review.findings}`, "");
  lines.push(...table(["扱い", "件数", "割合"], [
    ["fixed", String(review.fixed), percent(review.ratios.fixed)],
    ["deferred", String(review.deferred), percent(review.ratios.deferred)],
    ["rejected", String(review.rejected), percent(review.ratios.rejected)],
  ]), "");

  lines.push("## egress の拒否", "");
  lines.push(report.egress.runs_recorded === 0
    ? "記録なし (egress_denied_count を持つ run がない)"
    : `拒否の合計: ${report.egress.denied_total} / 拒否があった run: ${report.egress.runs_with_denials} / 記録のある run: ${report.egress.runs_recorded}`, "");

  lines.push("## blocked / failed の run", "");
  lines.push(...(report.attention.length === 0
    ? ["(なし)"]
    : table(["対象", "状態", "failure_code", "消費額", "run"], report.attention.map((run) => [
      `${run.repository}#${run.issue_number ?? "-"}`,
      run.state,
      run.failure_code ?? "-",
      run.consumed_usd === null ? "-" : usd(run.consumed_usd),
      run.run_id,
    ]))));
  return `${lines.join("\n")}\n`;
}

function table(header: string[], rows: string[][]): string[] {
  return [`| ${header.join(" | ")} |`, `|${header.map(() => " --- ").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)];
}

function countTable(label: string, counts: Record<string, number>): string[] {
  const rows = Object.entries(counts).sort(([leftKey, left], [rightKey, right]) => right - left || leftKey.localeCompare(rightKey));
  return rows.length === 0 ? ["(なし)"] : table([label, "件数"], rows.map(([key, count]) => [key, String(count)]));
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function seconds(milliseconds: number): string {
  return `${Math.round(milliseconds / 1000)}s`;
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}
