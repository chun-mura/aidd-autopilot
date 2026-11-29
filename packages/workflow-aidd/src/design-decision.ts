/**
 * Decides whether the design phase runs. The table is in
 * docs/superpowers/specs/2026-11-29-triage-needs-design-design.md (section 4); each row has one test.
 * The size label, when present, takes precedence over triage's size and needs_design.
 */
export type DesignRow = "label_ml" | "label_s" | "triage_ml" | "needs_design" | "direct";
export type DesignDecision = { run: boolean; row: DesignRow; needs_design: boolean };

type SizeLabel = "S" | "M" | "L";

export function decideDesign(
  labelSize: SizeLabel | undefined,
  triage: { size: SizeLabel; needs_design: boolean },
): DesignDecision {
  const needs_design = triage.needs_design;
  if (labelSize === "M" || labelSize === "L") return { run: true, row: "label_ml", needs_design };
  if (labelSize === "S") return { run: false, row: "label_s", needs_design };
  if (triage.size !== "S") return { run: true, row: "triage_ml", needs_design };
  return needs_design
    ? { run: true, row: "needs_design", needs_design }
    : { run: false, row: "direct", needs_design };
}

/**
 * Returns the fixed sentence appended to the PR body when the S label overrode triage's
 * needs_design. The text never includes model output, so it cannot break the PR body format.
 */
export function overrideNotice(decision: DesignDecision): string | undefined {
  if (decision.row !== "label_s" || !decision.needs_design) return undefined;
  return "設計: 実施していません。triage は設計が必要と判定しましたが、aidd:size-S ラベルを優先しました。判定の理由は run の成果物 (artifacts.triage) にあります。";
}
