import { ALWAYS_HIGH_RISK_PATHS, type ReviewRisk, type RunRequest, validateReviewRisk } from "@aidd-autopilot/contracts";

/** The only labels the controller applies for review risk. Nothing else is ever added to a pull request. */
export const RISK_LABELS = ["aidd:risk-low", "aidd:risk-high"] as const;
export type RiskLabel = (typeof RISK_LABELS)[number];

export function isRiskLabel(value: string): value is RiskLabel {
  return (RISK_LABELS as readonly string[]).includes(value);
}

export interface ReviewRiskOutcome {
  label: RiskLabel;
  /** Present only in `label` mode. In shadow mode the classification is shown in the body and nothing else changes. */
  apply: boolean;
  /** The fixed-format "リスク判定" section appended to the pull request body. */
  text: string;
}

const HEADING = "## リスク判定";
/** Workflow failure codes are fixed identifiers; anything else is not echoed. */
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Composes the review risk section from the pinned policy and the `review_risk` artifact. The artifact is model
 * output relayed by the runner, so it is validated again here: schema (bounded single lines, no tool markup), the
 * matched rules must come from the pinned policy, and the level must follow from the model level and the matches.
 * Anything missing or inconsistent becomes high risk with a fixed text. The run is never blocked by it: the
 * classification only routes human review, and approval and merging stay with a human.
 */
export function reviewRiskOutcome(policy: RunRequest["review_risk"], artifacts: Readonly<Record<string, string>>): ReviewRiskOutcome {
  const mode = policy?.mode ?? "shadow";
  const checked = checkArtifact(policy, artifacts);
  const level = checked.ok ? checked.risk.level : "high";
  const label: RiskLabel = level === "high" ? "aidd:risk-high" : "aidd:risk-low";
  const lines = [
    HEADING,
    "",
    `判定: ${level === "high" ? "高リスク" : "低リスク"} (\`${label}\`)`,
    mode === "label"
      ? `運用: label (この PR にラベル \`${label}\` を付けます)`
      : "運用: shadow (判定の記録だけで、ラベルは付けません。`.aidd/autopilot.json` の `review_risk.mode` を `label` にすると付けます)",
    "",
    "人のレビューの振り分けのための参考情報です。承認や自動マージは行いません。",
    "",
  ];
  if (checked.ok) {
    const { risk } = checked;
    lines.push(
      `モデルの判定 (aidd autonomous-review の高リスク領域): ${risk.model.level === "high" ? "高リスク" : "低リスク"}`,
      ...risk.model.reasons.map((reason) => `- ${inert(reason)}`),
      "",
      risk.matched_rules.length === 0
        ? "高リスクのパス規則に一致した変更はありません。"
        : "高リスクのパス規則に一致した変更があります:",
      ...risk.matched_rules.map((rule) => `- \`${rule}\``),
      "",
      "### 確認観点",
      "",
      ...risk.model.checklist.map((item) => `- [ ] ${inert(item)}`),
    );
  } else {
    lines.push(`リスク判定を読めなかったため、高リスクとして扱います (${checked.reason})。`);
  }
  return { label, apply: mode === "label", text: lines.join("\n") };
}

/** Model lines cannot open HTML, so they cannot hide text or forge the run marker comment the adapter appends. */
function inert(text: string): string {
  return text.replaceAll("<", "&lt;");
}

function checkArtifact(
  policy: RunRequest["review_risk"],
  artifacts: Readonly<Record<string, string>>,
): { ok: true; risk: ReviewRisk } | { ok: false; reason: string } {
  const raw = artifacts.review_risk;
  if (raw === undefined) {
    const code = artifacts.review_risk_error;
    return { ok: false, reason: code !== undefined && FAILURE_CODE.test(code) ? code : "review_risk_missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, reason: "review_risk_not_json" };
  }
  const validated = validateReviewRisk(parsed);
  if (!validated.ok) return { ok: false, reason: "review_risk_invalid" };
  const risk = validated.value;
  const allowed = new Set([...ALWAYS_HIGH_RISK_PATHS, ...(policy?.high_risk_paths ?? [])]);
  if (!risk.matched_rules.every((rule) => allowed.has(rule))) return { ok: false, reason: "review_risk_unknown_rule" };
  const expected = risk.model.level === "high" || risk.matched_rules.length > 0 ? "high" : "low";
  if (risk.level !== expected) return { ok: false, reason: "review_risk_inconsistent" };
  return { ok: true, risk };
}
