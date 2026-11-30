import { readFile } from "node:fs/promises";

/**
 * Reads the high-risk areas from aidd's autonomous-review SKILL.md, section "リスク別の最終判定": the list after
 * the colon of its first paragraph. Only that list is returned, so the risk phase never receives the skill's
 * approval or auto-merge rules, and autopilot keeps no classification criteria of its own.
 */
export class RiskCriteriaError extends Error {
  readonly code = "risk_criteria_unavailable";

  constructor() {
    super("risk_criteria_unavailable");
    this.name = "RiskCriteriaError";
  }
}

const sectionHeading = "## リスク別の最終判定";

export async function loadRiskCriteria(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new RiskCriteriaError();
  }
  const criteria = extractCriteria(text);
  if (criteria === undefined) throw new RiskCriteriaError();
  return criteria;
}

function extractCriteria(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf(sectionHeading);
  if (start < 0) return undefined;
  const paragraph = lines.slice(start + 1).find((line) => line.trim().length > 0);
  if (paragraph === undefined || paragraph.startsWith("#")) return undefined;
  const colon = paragraph.indexOf(": ");
  if (colon < 0) return undefined;
  const list = paragraph.slice(colon + 2).replace(/。$/, "").trim();
  return list.length > 0 ? list : undefined;
}
