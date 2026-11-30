import { describe, expect, it } from "vitest";
import { type FieldFailure, diagnoseDesignReviewArtifact, diagnoseVerificationArtifact, validateFailureDiagnostics } from "../src/artifact-diagnostics.js";

describe("validateFailureDiagnostics", () => {
  it("counts every distinct failure but lists at most ten", () => {
    const fields = ["$", "ambiguous", "questions", "size", "summary", "doc_path", "critical", "findings", "fixed", "status", "details", "checks"] as const;
    const failures: FieldFailure[] = fields.map((field) => ({ field, reason: "missing" }));

    const diagnostics = validateFailureDiagnostics("triage", "{}", {}, failures);

    expect(diagnostics.invalid_field_count).toBe(12);
    expect(diagnostics.invalid_fields).toHaveLength(10);
    expect(diagnostics.invalid_fields?.[0]).toEqual({ field: "$", reason: "missing" });
  });

  it("names the field that carries tool-call markup without copying the text", () => {
    const failures = diagnoseVerificationArtifact({ status: "pass", details: "ok</parameter>", checks: ["npm test"] });

    expect(failures).toEqual([{ field: "details", reason: "tool_markup" }]);
  });

  it("names a missing split_needed in any design-review round", () => {
    expect(diagnoseDesignReviewArtifact({ critical: false, findings: [] })).toEqual([{ field: "split_needed", reason: "missing" }]);
    expect(diagnoseDesignReviewArtifact({ critical: true, findings: ["x"] })).toEqual([{ field: "split_needed", reason: "missing" }]);
  });

  it("reports an unidentified failure rather than an empty list when no field was named", () => {
    const diagnostics = validateFailureDiagnostics("implement", "{}", {}, []);

    expect(diagnostics).toMatchObject({
      invalid_field_count: 1,
      invalid_fields: [{ field: "$", reason: "unidentified" }],
    });
  });
});
