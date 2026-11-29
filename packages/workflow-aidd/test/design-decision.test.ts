import { describe, expect, it } from "vitest";
import { decideDesign, overrideNotice } from "../src/design-decision.js";

// One case per row of the decision table in docs/superpowers/specs/2026-11-29-triage-needs-design-design.md (section 4).
describe("decideDesign", () => {
  it("label_ml: an M or L size label runs design whatever triage says", () => {
    expect(decideDesign("M", { size: "S", needs_design: false })).toEqual({ run: true, row: "label_ml", needs_design: false });
    expect(decideDesign("L", { size: "S", needs_design: false })).toEqual({ run: true, row: "label_ml", needs_design: false });
  });

  it("label_s: an S size label skips design even when triage says it is needed", () => {
    expect(decideDesign("S", { size: "M", needs_design: true })).toEqual({ run: false, row: "label_s", needs_design: true });
  });

  it("triage_ml: without a label, triage M or L runs design", () => {
    expect(decideDesign(undefined, { size: "M", needs_design: false })).toEqual({ run: true, row: "triage_ml", needs_design: false });
    expect(decideDesign(undefined, { size: "L", needs_design: false })).toEqual({ run: true, row: "triage_ml", needs_design: false });
  });

  it("needs_design: without a label, triage S with needs_design true runs design", () => {
    expect(decideDesign(undefined, { size: "S", needs_design: true })).toEqual({ run: true, row: "needs_design", needs_design: true });
  });

  it("direct: without a label, triage S with needs_design false skips design", () => {
    expect(decideDesign(undefined, { size: "S", needs_design: false })).toEqual({ run: false, row: "direct", needs_design: false });
  });
});

describe("overrideNotice", () => {
  it("returns the fixed sentence only for label_s with needs_design true", () => {
    expect(overrideNotice({ run: false, row: "label_s", needs_design: true })).toBe(
      "設計: 実施していません。triage は設計が必要と判定しましたが、aidd:size-S ラベルを優先しました。判定の理由は run の成果物 (artifacts.triage) にあります。",
    );
  });

  it("returns nothing for label_s when triage did not ask for design", () => {
    expect(overrideNotice({ run: false, row: "label_s", needs_design: false })).toBeUndefined();
  });

  it("returns nothing for the other rows", () => {
    expect(overrideNotice({ run: true, row: "label_ml", needs_design: true })).toBeUndefined();
    expect(overrideNotice({ run: true, row: "triage_ml", needs_design: true })).toBeUndefined();
    expect(overrideNotice({ run: true, row: "needs_design", needs_design: true })).toBeUndefined();
    expect(overrideNotice({ run: false, row: "direct", needs_design: false })).toBeUndefined();
  });
});
