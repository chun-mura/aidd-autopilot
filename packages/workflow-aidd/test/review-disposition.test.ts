import { describe, expect, it } from "vitest";
import { validateDisposition, validateDispositions } from "../src/index.js";

describe("review dispositions", () => {
  it("records each review finding disposition", () => {
    expect(validateDisposition({
      finding_id: "r1",
      status: "deferred",
      rationale: "ADR-12",
      tracking_url: "https://example.test/issues/1",
    })).toBe(true);
  });

  it.each([
    [{ finding_id: "r1", status: "deferred", rationale: "ADR-12" }],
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
