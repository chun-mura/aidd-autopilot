import { describe, expect, it } from "vitest";
import { validateRunEvent, validateRunRequest, validateRunResult } from "../src/index.js";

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

  it("accepts only a normalized task size override", () => {
    const base = {
      schema_version: 1,
      run_id: "run-1",
      task: { provider: "github", repository: "o/r", issue_number: 7 },
      issue_context: { title: "x", body: "", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
      workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
    };

    expect(validateRunRequest({ ...base, task: { ...base.task, size: "M" } }).ok).toBe(true);
    expect(validateRunRequest({ ...base, task: { ...base.task, size: "medium" } }).ok).toBe(false);
  });

  it("rejects an unknown result status", () => {
    expect(validateRunResult({ schema_version: 1, run_id: "run-1", status: "done" }).ok).toBe(false);
  });

  it("rejects an invalid result completion timestamp", () => {
    expect(validateRunResult({
      schema_version: 1,
      run_id: "run-1",
      status: "succeeded",
      finished_at: "not-a-date",
      artifacts: {},
    }).ok).toBe(false);
  });

  it("accepts both legacy results and digest-pinned manifest references", () => {
    const legacyResult = {
      schema_version: 1,
      run_id: "run-1",
      status: "succeeded",
      finished_at: "2026-08-01T00:00:00.000Z",
      artifacts: {},
    };

    expect(validateRunResult(legacyResult)).toMatchObject({ ok: true });
    expect(validateRunResult({
      ...legacyResult,
      manifest: {
        file: `manifest.${"a".repeat(64)}.json`,
        sha256: "a".repeat(64),
      },
    })).toMatchObject({ ok: true });
    expect(validateRunResult({
      ...legacyResult,
      manifest: { file: "manifest.json", sha256: "not-a-digest" },
    }).ok).toBe(false);
    expect(validateRunResult({
      ...legacyResult,
      manifest: {
        file: `manifest.${"a".repeat(64)}.json`,
        sha256: "b".repeat(64),
      },
    }).ok).toBe(false);
  });

  it("rejects an invalid event timestamp", () => {
    expect(validateRunEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_started",
      occurred_at: "not-a-date",
    }).ok).toBe(false);
  });
});
