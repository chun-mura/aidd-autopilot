import {
  ALWAYS_HIGH_RISK_PATHS,
  type RiskAssessment,
  type RunRequest,
  stripInvisibleCharacters,
  validateReviewRisk,
} from "@aidd-autopilot/contracts";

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
 * Composes the review risk section. The level is high when any of these holds:
 * - the path match the runner parent took from the ingest stage (`risk_path_matches`, every commit) found a rule,
 *   or is missing or names a rule outside the pinned policy;
 * - the model said high, or its `review_risk` artifact is missing or does not validate.
 * Only the model's assessment is read from the artifact (validated again: bounded single lines, no tool markup).
 * The agent stage's own path match in it is informational and never lowers the level. The run is never blocked
 * here: the classification only routes human review, and approval and merging stay with a human.
 */
export function reviewRiskOutcome(
  policy: RunRequest["review_risk"],
  artifacts: Readonly<Record<string, string>>,
  trustedMatches: readonly string[] | undefined,
): ReviewRiskOutcome {
  const mode = policy?.mode ?? "shadow";
  const model = checkModel(artifacts);
  const allowed = new Set([...ALWAYS_HIGH_RISK_PATHS, ...(policy?.high_risk_paths ?? [])]);
  const paths = trustedMatches !== undefined && trustedMatches.every((rule) => allowed.has(rule)) ? trustedMatches : undefined;
  const level = !model.ok || model.assessment.level === "high" || paths === undefined || paths.length > 0 ? "high" : "low";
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
    ...(model.ok
      ? [
        `モデルの判定 (aidd autonomous-review の高リスク領域): ${model.assessment.level === "high" ? "高リスク" : "低リスク"}`,
        ...model.assessment.reasons.map((reason) => `- ${inert(reason)}`),
      ]
      : [`モデルの判定を読めなかったため、高リスクとして扱います (${model.reason})。`]),
    "",
    ...(paths === undefined
      ? ["変更パスの照合結果 (ingest) が無いか不正なため、高リスクとして扱います。"]
      : paths.length === 0
        ? ["高リスクのパス規則に一致した変更はありません (ingest がすべてのコミットで照合)。"]
        : ["高リスクのパス規則に一致した変更があります (ingest がすべてのコミットで照合):", ...paths.map((rule) => `- \`${rule}\``)]),
    ...(model.ok
      ? ["", "### 確認観点", "", ...model.assessment.checklist.map((item) => `- [ ] ${inert(item)}`)]
      : []),
  ];
  return { label, apply: mode === "label", text: lines.join("\n") };
}

/**
 * Model lines cannot open HTML (so they cannot hide text or forge the run marker comment the adapter appends), and
 * carry no invisible character that could hide or reorder text.
 */
function inert(text: string): string {
  return stripInvisibleCharacters(text).replaceAll("<", "&lt;");
}

function checkModel(artifacts: Readonly<Record<string, string>>): { ok: true; assessment: RiskAssessment } | { ok: false; reason: string } {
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
  return { ok: true, assessment: validated.value.model };
}
