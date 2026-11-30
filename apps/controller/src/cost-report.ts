import { summarizeSpending, type RunRecord, type SpendingRow } from "@aidd-autopilot/core";
import { parseInstant } from "./run-report.js";

// `controller cost`: spending grouped by repository, UTC day, or UTC month. It sums with the same function
// and attribution as the period caps (a run counts in the period of its dispatch time, with the remaining
// budget of an unfinished run as reserved), so a day's row is what the daily cap counted for that day.
// `controller report` windows runs by their last state change instead, for outcome review.

export interface CostOptions {
  since: Date;
  until: Date;
  by: "repository" | "day" | "month";
  json: boolean;
}

export interface CostReport {
  schema_version: 1;
  window: { since: string; until: string; basis: "started_at" };
  by: CostOptions["by"];
  rows: SpendingRow[];
  total: SpendingRow;
}

/**
 * Parses `[--since <ISO date | Nd | Nh>] [--until <ISO date>] [--by repository|day|month] [--json]`. The
 * window defaults to the current UTC month up to now, grouped by day. Undefined for anything else.
 */
export function parseCostArguments(arguments_: readonly string[], now: Date): CostOptions | undefined {
  let since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  let until = now;
  let by: CostOptions["by"] = "day";
  let json = false;
  const seen = new Set<string>();
  for (let index = 0; index < arguments_.length; index += 1) {
    const flag = arguments_[index]!;
    if (seen.has(flag)) return undefined;
    seen.add(flag);
    if (flag === "--json") {
      json = true;
      continue;
    }
    const value = arguments_[index + 1];
    index += 1;
    if (value === undefined) return undefined;
    if (flag === "--since" || flag === "--until") {
      const parsed = parseInstant(value, now);
      if (parsed === undefined) return undefined;
      if (flag === "--since") since = parsed;
      else until = parsed;
    } else if (flag === "--by" && (value === "repository" || value === "day" || value === "month")) {
      by = value;
    } else {
      return undefined;
    }
  }
  if (since.getTime() >= until.getTime()) return undefined;
  return { since, until, by, json };
}

export function buildCostReport(records: readonly RunRecord[], options: CostOptions): CostReport {
  const { rows, total } = summarizeSpending({ records, since: options.since, until: options.until, by: options.by });
  return {
    schema_version: 1,
    window: { since: options.since.toISOString(), until: options.until.toISOString(), basis: "started_at" },
    by: options.by,
    rows,
    total,
  };
}

export function renderCostReport(report: CostReport): string {
  const label = report.by === "repository" ? "リポジトリ" : report.by === "day" ? "日 (UTC)" : "月 (UTC)";
  const lines = [
    `期間: ${report.window.since} 〜 ${report.window.until} (dispatch の時刻で判定)`,
    "",
    `| ${label} | run | 消費額 | 予約 |`,
    "| --- | --- | --- | --- |",
    ...report.rows.map((row) => `| ${row.key} | ${row.runs} | ${usd(row.spent_usd)} | ${usd(row.reserved_usd)} |`),
    `| 合計 | ${report.total.runs} | ${usd(report.total.spent_usd)} | ${usd(report.total.reserved_usd)} |`,
    "",
    "予約は終わっていない run がまだ使える額 (タスク予算 − 消費額)。",
  ];
  return `${lines.join("\n")}\n`;
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}
