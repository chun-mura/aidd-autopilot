import { describe, expect, it } from "vitest";
import { validateDisposition, validateDispositions } from "../src/index.js";

describe("review dispositions", () => {
  it("records each review finding disposition", () => {
    expect(validateDisposition({ finding_id: "r1", status: "deferred", rationale: "ADR-12" })).toBe(true);
  });

  it("accepts a deferred finding with only a rationale, since the PR body is the tracking point", () => {
    expect(validateDisposition({ finding_id: "r2", status: "deferred", rationale: "再テストで検査が失敗" })).toBe(true);
  });

  it.each(["r1", "finding.2-a_b", "A".repeat(64)])("accepts the finding id %s", (finding_id) => {
    expect(validateDisposition({ finding_id, status: "rejected", rationale: "対象外" })).toBe(true);
  });

  it.each(["", "r1\n- injected", "r1 x", "</invoke>", "a".repeat(65), "日本語"])(
    "rejects the finding id %j, which would be copied into the PR body",
    (finding_id) => {
      expect(validateDisposition({ finding_id, status: "rejected", rationale: "対象外" })).toBe(false);
    },
  );

  it.each([
    [{ finding_id: "r1", status: "deferred" }],
    [{ finding_id: "r1", status: "deferred", rationale: "" }],
    [{ finding_id: "r1", status: "rejected" }],
    [{ finding_id: "r1", status: "fixed", evidence: [] }],
  ])("rejects a disposition missing required evidence", (disposition) => {
    expect(validateDisposition(disposition)).toBe(false);
  });

  it("requires a disposition for every reported finding", () => {
    expect(validateDispositions(
      ["r1", "r2"],
      [{ finding_id: "r1", status: "fixed", evidence: ["npm test"] }],
    )).toBe(false);
  });
});
