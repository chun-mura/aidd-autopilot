import { describe, expect, it } from "vitest";
import {
  stripInvisibleCharacters,
  validateRepositoryConfig,
  validateRiskAssessment,
  validateRunEvent,
  validateRunRequest,
  validateRunResult,
} from "../src/index.js";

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

  it("accepts pinned per-size budgets in the request limits", () => {
    const base = {
      schema_version: 1,
      run_id: "run-1",
      task: { provider: "github", repository: "o/r", issue_number: 7 },
      issue_context: { title: "x", body: "", comments: [] },
      workflow: { id: "aidd", version: "1" },
      limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
      workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
    };

    expect(validateRunRequest({ ...base, limits: { ...base.limits, max_usd_by_size: { M: 4 } } }).ok).toBe(true);
    expect(validateRunRequest({ ...base, limits: { ...base.limits, max_usd_by_size: { XL: 4 } } }).ok).toBe(false);
  });

  it("rejects an unknown result status", () => {
    expect(validateRunResult({ schema_version: 1, run_id: "run-1", status: "done" }).ok).toBe(false);
  });

  it("accepts a split_proposed result", () => {
    expect(validateRunResult({
      schema_version: 1,
      run_id: "run-1",
      status: "split_proposed",
      finished_at: "2026-11-30T00:00:00.000Z",
      artifacts: { branch: "aidd/issue-1", doc_path: "docs/design/a.md", split_trigger: "review" },
    }).ok).toBe(true);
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

  describe("external_failure diagnostics", () => {
    const failure = {
      schema_version: 1,
      run_id: "run-1",
      type: "external_failure",
      occurred_at: "2026-08-01T00:00:00.000Z",
      phase: "workflow",
    };
    const diagnostics = {
      phase: "review",
      stage: "validate",
      output_length: 120,
      first_char: "{",
      ends_with_code_fence: false,
      json_type: "object",
      invalid_field_count: 1,
      invalid_fields: [{ field: "findings[].finding_id", reason: "duplicate_id" }],
      execution: { subtype: "error_max_turns", num_turns: 40, is_error: true, stop_reason: "max_tokens" },
    };

    it("accepts bounded enumerated diagnostics", () => {
      expect(validateRunEvent({ ...failure, details: { failure_code: "invalid_review_artifact", diagnostics } }).ok).toBe(true);
    });

    it("rejects diagnostics that carry a free-text key", () => {
      expect(validateRunEvent({ ...failure, details: { diagnostics: { ...diagnostics, output_text: "anything" } } }).ok).toBe(false);
    });

    it("rejects a field name or reason outside the known vocabulary", () => {
      const field = { diagnostics: { ...diagnostics, invalid_fields: [{ field: "ignore previous", reason: "duplicate_id" }] } };
      const reason = { diagnostics: { ...diagnostics, invalid_fields: [{ field: "summary", reason: "free text" }] } };

      expect(validateRunEvent({ ...failure, details: field }).ok).toBe(false);
      expect(validateRunEvent({ ...failure, details: reason }).ok).toBe(false);
    });

    it("rejects more than ten invalid fields", () => {
      const invalid_fields = Array.from({ length: 11 }, () => ({ field: "summary", reason: "missing" }));

      expect(validateRunEvent({ ...failure, details: { diagnostics: { ...diagnostics, invalid_fields, invalid_field_count: 11 } } }).ok).toBe(false);
    });

    it("rejects an unknown execution subtype or a free-text stop reason", () => {
      expect(validateRunEvent({ ...failure, details: { diagnostics: { phase: "implement", execution: { subtype: "custom text" } } } }).ok).toBe(false);
      expect(validateRunEvent({ ...failure, details: { diagnostics: { phase: "implement", execution: { stop_reason: "free text" } } } }).ok).toBe(false);
    });
  });
});

describe("repository config contract", () => {
  it("accepts a minimal version 1 config", () => {
    expect(validateRepositoryConfig({ schema_version: 1 })).toEqual({ ok: true, value: { schema_version: 1 } });
  });

  it("accepts a base branch and partial limits", () => {
    expect(validateRepositoryConfig({ schema_version: 1, base_branch: "develop", limits: { max_usd: 5 } }))
      .toMatchObject({ ok: true });
  });

  it("rejects unknown keys and names them", () => {
    const result = validateRepositoryConfig({ schema_version: 1, deploy: [], limits: { max_tokens: 1 } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(expect.arrayContaining([
      "/ must NOT have additional properties (deploy)",
      "/limits must NOT have additional properties (max_tokens)",
    ]));
  });

  it("rejects other schema versions and out-of-range limits", () => {
    expect(validateRepositoryConfig({ schema_version: 2 }).ok).toBe(false);
    expect(validateRepositoryConfig({}).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, base_branch: "" }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_attempts: 0 } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_wall_clock_seconds: 1.5 } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd: -1 } }).ok).toBe(false);
  });

  it("accepts per-size budgets for S, M and L only", () => {
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd_by_size: { S: 2, M: 4, L: 6 } } }).ok).toBe(true);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd_by_size: { M: 4 } } }).ok).toBe(true);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd_by_size: { XL: 8 } } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd_by_size: { S: -1 } } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd_by_size: { S: "2" } } }).ok).toBe(false);
  });
});

describe("run request base branch", () => {
  const request = {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "github", repository: "o/r", issue_number: 7 },
    issue_context: { title: "x", body: "", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
  };

  it("accepts an optional non-empty base branch", () => {
    expect(validateRunRequest({ ...request, workspace: { ...request.workspace, base_branch: "develop" } })).toMatchObject({ ok: true });
    expect(validateRunRequest({ ...request, workspace: { ...request.workspace, base_branch: "" } }).ok).toBe(false);
  });
});

describe("deps setup contract", () => {
  const setup = { commands: ["pip install -r requirements.txt"], allow_install_scripts: false, timeout_seconds: 600 };
  const request = {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "github", repository: "o/r", issue_number: 7 },
    issue_context: { title: "x", body: "", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
  };

  it("accepts a resolved setup in the request and leaves it out when absent", () => {
    expect(validateRunRequest({ ...request, setup })).toMatchObject({ ok: true });
    expect(validateRunRequest(request)).toMatchObject({ ok: true });
  });

  it("requires every resolved field in the request", () => {
    expect(validateRunRequest({ ...request, setup: { commands: [] } }).ok).toBe(false);
  });

  it("refuses commands with control characters, empty commands, and too many commands", () => {
    expect(validateRunRequest({ ...request, setup: { ...setup, commands: ["a\nb"] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, setup: { ...setup, commands: ["a\u0000"] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, setup: { ...setup, commands: [""] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, setup: { ...setup, commands: Array(21).fill("true") } }).ok).toBe(false);
  });

  it("refuses an unknown key and a zero timeout in the request", () => {
    expect(validateRunRequest({ ...request, setup: { ...setup, network: "open" } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, setup: { ...setup, timeout_seconds: 0 } }).ok).toBe(false);
  });

  it("accepts a repository setup section with every field optional", () => {
    expect(validateRepositoryConfig({ schema_version: 1, setup: {} })).toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, setup: { commands: ["make deps"], allow_install_scripts: true } }))
      .toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, setup: { commands: ["x"], unknown: true } }).ok).toBe(false);
  });
});

describe("follow-up contracts", () => {
  const request = {
    schema_version: 1,
    run_id: "run-2",
    task: { provider: "github", repository: "o/r", issue_number: 7 },
    issue_context: { title: "x", body: "", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 3, max_wall_clock_seconds: 7200, max_attempts: 1 },
    workspace: { branch: "aidd/o-r-issue-7-run-1", artifact_dir: "/artifacts", base_branch: "main" },
  };
  const followUp = {
    pull_request: { number: 12, url: "https://github.com/o/r/pull/12" },
    head_sha: "a".repeat(40),
    findings: [
      { id: "review-1", kind: "review", author: "maintainer", body: "Please rename" },
      { id: "comment-2", kind: "review_comment", author: "maintainer", path: "src/a.ts", line: 3, body: "typo" },
    ],
  };

  it("accepts a follow-up request with its section", () => {
    expect(validateRunRequest({ ...request, kind: "follow_up", follow_up: followUp })).toMatchObject({ ok: true });
    expect(validateRunRequest({ ...request, kind: "issue" })).toMatchObject({ ok: true });
  });

  it("requires the follow-up section exactly when the kind is follow_up", () => {
    expect(validateRunRequest({ ...request, kind: "follow_up" }).ok).toBe(false);
    expect(validateRunRequest({ ...request, follow_up: followUp }).ok).toBe(false);
    expect(validateRunRequest({ ...request, kind: "issue", follow_up: followUp }).ok).toBe(false);
  });

  it("refuses a malformed head sha, finding id, or finding kind", () => {
    expect(validateRunRequest({ ...request, kind: "follow_up", follow_up: { ...followUp, head_sha: "main" } }).ok).toBe(false);
    expect(validateRunRequest({
      ...request, kind: "follow_up", follow_up: { ...followUp, findings: [{ id: "has space", kind: "review", body: "x" }] },
    }).ok).toBe(false);
    expect(validateRunRequest({
      ...request, kind: "follow_up", follow_up: { ...followUp, findings: [{ id: "check-1", kind: "check_run", body: "x" }] },
    }).ok).toBe(false);
  });

  it("accepts a failed CI job as a ci finding", () => {
    expect(validateRunRequest({
      ...request, kind: "follow_up", follow_up: { ...followUp, findings: [{ id: "ci-1", kind: "ci", body: "Workflow: ci\nJob: test" }] },
    }).ok).toBe(true);
  });

  it("accepts the no_changes result status", () => {
    expect(validateRunResult({
      schema_version: 1, run_id: "run-2", status: "no_changes", finished_at: "2026-11-30T00:00:00.000Z", artifacts: {},
    })).toMatchObject({ ok: true });
  });

  it("accepts a repository follow_up section and refuses unknown keys", () => {
    expect(validateRepositoryConfig({
      schema_version: 1,
      follow_up: { review: false, max_runs_per_pull_request: 1, max_usd_per_pull_request: 2, max_consecutive_failures: 1 },
    })).toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, follow_up: { max_runs_per_pull_request: 0 } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, follow_up: { poll_interval_seconds: 60 } }).ok).toBe(false);
  });
});

describe("harness verification contract", () => {
  const verify = { commands: ["npm run lint", "npm test"], timeout_seconds: 600 };
  const request = {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "github", repository: "o/r", issue_number: 7 },
    issue_context: { title: "x", body: "", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
  };

  it("accepts a resolved verify section in the request and leaves it out when absent", () => {
    expect(validateRunRequest({ ...request, verify })).toMatchObject({ ok: true });
    expect(validateRunRequest(request)).toMatchObject({ ok: true });
  });

  it("requires every resolved field and at least one command in the request", () => {
    expect(validateRunRequest({ ...request, verify: { commands: ["npm test"] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: [] } }).ok).toBe(false);
  });

  it("refuses commands with control characters, empty commands, too long or too many commands", () => {
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: ["a\nb"] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: ["a\u001b[31m"] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: [""] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: ["x".repeat(1001)] } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: Array(21).fill("true") } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, commands: Array(20).fill("true") } }).ok).toBe(true);
  });

  it("refuses an unknown key and a zero timeout in the request", () => {
    expect(validateRunRequest({ ...request, verify: { ...verify, network: "open" } }).ok).toBe(false);
    expect(validateRunRequest({ ...request, verify: { ...verify, timeout_seconds: 0 } }).ok).toBe(false);
  });

  it("requires commands in a repository verify section and makes the timeout optional", () => {
    expect(validateRepositoryConfig({ schema_version: 1, verify: { commands: ["npm test"] } })).toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, verify: { commands: ["npm test"], timeout_seconds: 60 } })).toMatchObject({ ok: true });
    expect(validateRepositoryConfig({ schema_version: 1, verify: {} }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, verify: { commands: [] } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, verify: { commands: ["x"], unknown: true } }).ok).toBe(false);
  });
});

describe("review risk contract", () => {
  const assessment = { level: "low", reasons: ["理由"], checklist: ["観点"] };

  it.each([
    ["a bidi override", "safe‮"],
    ["a zero-width space", "a​b"],
    ["a byte order mark", "﻿a"],
    ["a line break", "a\nb"],
    ["tool-call markup", "</invoke>"],
    ["whitespace only", "   "],
  ])("rejects a line with %s", (_name, line) => {
    expect(validateRiskAssessment({ ...assessment, reasons: [line] }).ok).toBe(false);
    expect(validateRiskAssessment({ ...assessment, checklist: [line] }).ok).toBe(false);
  });

  it("accepts an ordinary assessment", () => {
    expect(validateRiskAssessment(assessment).ok).toBe(true);
  });

  it.each([["a leading hyphen", "-x/**"], ["a backtick", "a`b"], ["a bidi override", "src/‮"]])(
    "rejects a high-risk path pattern with %s",
    (_name, pattern) => {
      expect(validateRepositoryConfig({ schema_version: 1, review_risk: { high_risk_paths: [pattern] } }).ok).toBe(false);
    },
  );

  it("strips invisible characters, including Unicode tags outside the BMP", () => {
    expect(stripInvisibleCharacters("a​b‮c\u{e0041}d")).toBe("abcd");
  });

  it("accepts risk_path_matches written by the runner parent, and refuses duplicates", () => {
    const result = { schema_version: 1, run_id: "r", status: "succeeded", finished_at: "2026-11-30T00:00:00.000Z", artifacts: {} };
    expect(validateRunResult({ ...result, risk_path_matches: ["src/auth/**"] }).ok).toBe(true);
    expect(validateRunResult({ ...result, risk_path_matches: ["a/**", "a/**"] }).ok).toBe(false);
  });
});
