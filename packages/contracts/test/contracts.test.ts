import { describe, expect, it } from "vitest";
import { validateRunRequest, validateRunResult } from "../src/index.js";

describe("artifact contracts", () => {
  it("accepts a version 1 request", () => {
    expect(validateRunRequest({
      schema_version: 1,
      run_id: "run-1",
      task: { provider: "github", repository: "o/r", issue_number: 7 },
      issue_context: { title: "x", body: "", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
      workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
    })).toMatchObject({ ok: true });
  });

  it("rejects an unknown result status", () => {
    expect(validateRunResult({ schema_version: 1, run_id: "run-1", status: "done" }).ok).toBe(false);
  });
});
