import type { FromSchema } from "json-schema-to-ts";

const nonEmptyString = { type: "string", minLength: 1 } as const;
/** Task budget per size (USD). Applied by the workflow once the size is known (label, else triage). */
const maxUsdBySize = {
  type: "object", additionalProperties: false,
  properties: {
    S: { type: "number", minimum: 0 },
    M: { type: "number", minimum: 0 },
    L: { type: "number", minimum: 0 },
  },
} as const;

/** knowledge.paths entries. Their form is checked by knowledgePathPatternProblem when the config is resolved. */
const knowledgePaths = { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 200 } } as const;
const knowledgeMaxAddedLines = { type: "integer", minimum: 1, maximum: 200 } as const;
const knowledgeMaxBytes = { type: "integer", minimum: 1, maximum: 16384 } as const;

/** One deps-stage command. Control characters are refused: each command is passed as one argv entry. */
const setupCommand = { type: "string", minLength: 1, maxLength: 1000, pattern: "^[^\\u0000-\\u001f\\u007f]+$" } as const;
const MAX_SETUP_COMMANDS = 20;
/** A follow-up finding id is copied into replies and idempotency markers, so it is a short token. */
const followUpFindingId = { type: "string", pattern: "^[A-Za-z0-9_.-]{1,64}$" } as const;
/** Upper bounds on what a follow-up request carries from GitHub. The controller truncates to these. */
export const MAX_FOLLOW_UP_FINDINGS = 100;
export const MAX_FOLLOW_UP_FINDING_BODY = 8000;
/** At most this many failed CI jobs are handed to one follow-up, each as one `ci` finding. */
export const MAX_FOLLOW_UP_CI_JOBS = 3;

/**
 * What a follow-up run is asked to address on an existing pull request. Every `body` is untrusted text
 * written on GitHub; the workflow passes it to the model only inside a delimited data block.
 */
const followUpSection = {
  type: "object", additionalProperties: false,
  required: ["pull_request", "head_sha", "findings"],
  properties: {
    pull_request: {
      type: "object", additionalProperties: false,
      required: ["number", "url"],
      properties: { number: { type: "integer", minimum: 1 }, url: nonEmptyString },
    },
    /** The pull request head the run starts from. The workspace's base commit, and the remote tip publish expects. */
    head_sha: { type: "string", pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" },
    findings: {
      type: "array", maxItems: MAX_FOLLOW_UP_FINDINGS,
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "kind", "body"],
        properties: {
          id: followUpFindingId,
          /** `ci`: a failed GitHub Actions job (workflow, job, and a bounded, sanitized log tail in `body`). */
          kind: { enum: ["review", "review_comment", "ci"] },
          author: nonEmptyString,
          path: nonEmptyString,
          line: { type: "integer", minimum: 1 },
          body: { type: "string", maxLength: MAX_FOLLOW_UP_FINDING_BODY },
        },
      },
    },
  },
} as const;
/** One harness verification command, bounded like a setup command: it is run as `sh -c <command>`. */
const verifyCommand = setupCommand;
const MAX_VERIFY_COMMANDS = 20;
const MAX_AUTOMATIONS = 10;

/**
 * Tool-call markup that leaked into model text, such as the closing tags of a tool call. Free text that
 * reaches a PR body, an Issue comment, or validation_summary must not carry it.
 */
export const toolMarkupPattern = "</?(?:antml:)?(?:invoke|parameter|function_calls)\\b";

/**
 * Invisible characters that can hide or reorder text: zero-width, bidi controls, word joiners, BOM, and Unicode
 * tags. Stripped from command output before a prompt and from model text before the PR body.
 */
export function stripInvisibleCharacters(text: string): string {
  return text.replace(/[​-‏‪-‮⁠-⁩﻿\u{e0000}-\u{e007f}]/gu, "");
}

/** The BMP part of the same set, as a JSON Schema character class body (schema patterns stay in the BMP). */
const invisibleCharacterClass = "\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff";

/**
 * A high-risk path pattern of the review risk policy (matchesAnyPattern syntax). It is rendered into the PR body
 * and passed to the ingest stage as one argv value, so it cannot start with "-" (it would read as a flag).
 */
const riskPathPattern = {
  type: "string", minLength: 1, maxLength: 200,
  pattern: `^[^\\u0000-\\u001f\\u007f\`${invisibleCharacterClass}-][^\\u0000-\\u001f\\u007f\`${invisibleCharacterClass}]*$`,
} as const;
const MAX_RISK_PATH_PATTERNS = 50;
/** `shadow` computes and shows the classification in the pull request body only; `label` also applies the risk label. */
const reviewRiskMode = { enum: ["shadow", "label"] } as const;

export const runRequestSchema = {
  $id: "https://aidd.dev/autopilot/run-request-1.json",
  type: "object",
  additionalProperties: false,
  required: ["schema_version", "run_id", "task", "issue_context", "workflow", "limits", "workspace"],
  properties: {
    schema_version: { const: 1 },
    run_id: nonEmptyString,
    /** Absent means "issue". A follow_up run adds commits to an existing autopilot pull request; it carries `follow_up`. */
    kind: { enum: ["issue", "follow_up"] },
    follow_up: followUpSection,
    task: {
      type: "object", additionalProperties: false,
      required: ["provider", "repository", "issue_number"],
      properties: {
        provider: nonEmptyString, repository: nonEmptyString,
        issue_number: { type: "integer", minimum: 1 }, display_name: nonEmptyString,
        size: { enum: ["S", "M", "L"] },
      },
    },
    issue_context: {
      type: "object", additionalProperties: false,
      required: ["title", "body", "comments"],
      properties: {
        title: { type: "string" }, body: { type: "string" },
        comments: {
          type: "array",
          items: {
            type: "object", additionalProperties: false,
            required: ["author", "body"],
            properties: { author: nonEmptyString, body: { type: "string" } },
          },
        },
      },
    },
    workflow: {
      type: "object", additionalProperties: false,
      required: ["id", "version"],
      properties: { id: nonEmptyString, version: nonEmptyString },
    },
    limits: {
      type: "object", additionalProperties: false,
      required: ["max_usd", "max_wall_clock_seconds", "max_attempts"],
      properties: {
        max_usd: { type: "number", minimum: 0 },
        max_wall_clock_seconds: { type: "integer", minimum: 1 },
        max_attempts: { type: "integer", minimum: 1 },
        max_usd_by_size: maxUsdBySize,
      },
    },
    workspace: {
      type: "object", additionalProperties: false,
      required: ["branch", "artifact_dir"],
      properties: {
        working_dir: nonEmptyString, branch: nonEmptyString, artifact_dir: nonEmptyString,
        /** Branch the workspace starts from and the pull request targets. Absent on requests written before base_branch existed. */
        base_branch: nonEmptyString,
      },
    },
    /**
     * Knowledge proposal settings pinned at dispatch (Issue #30). Absent when the repository declares no `knowledge`.
     * `paths` also marks a work pull request that changes a knowledge file; `enabled` lets the run propose additions.
     */
    knowledge: {
      type: "object", additionalProperties: false,
      required: ["enabled", "paths", "max_added_lines", "max_bytes", "max_usd"],
      properties: {
        enabled: { type: "boolean" },
        paths: knowledgePaths,
        max_added_lines: knowledgeMaxAddedLines,
        max_bytes: knowledgeMaxBytes,
        max_usd: { type: "number", minimum: 0 },
      },
    },
    /** Resolved deps-stage setup. Absent when the repository declares none, which keeps the npm default. */
    setup: {
      type: "object", additionalProperties: false,
      required: ["commands", "allow_install_scripts", "timeout_seconds"],
      properties: {
        commands: { type: "array", maxItems: MAX_SETUP_COMMANDS, items: setupCommand },
        allow_install_scripts: { type: "boolean" },
        timeout_seconds: { type: "integer", minimum: 1 },
      },
    },
    /**
     * Resolved harness verification: commands the workflow runs itself, in order, after implementation.
     * Absent when the repository declares none, which keeps the model-judged verify phase.
     */
    verify: {
      type: "object", additionalProperties: false,
      required: ["commands", "timeout_seconds"],
      properties: {
        commands: { type: "array", minItems: 1, maxItems: MAX_VERIFY_COMMANDS, items: verifyCommand },
        /** Per-command timeout. The remaining wall-clock limit can make it shorter. */
        timeout_seconds: { type: "integer", minimum: 1 },
      },
    },
    /** Resolved review risk policy from the default branch. Absent when the repository declares none: shadow mode, no paths. */
    review_risk: {
      type: "object", additionalProperties: false,
      required: ["mode", "high_risk_paths"],
      properties: {
        mode: reviewRiskMode,
        high_risk_paths: { type: "array", maxItems: MAX_RISK_PATH_PATTERNS, items: riskPathPattern },
      },
    },
  },
} as const;

export const runResultSchema = {
  $id: "https://aidd.dev/autopilot/run-result-1.json",
  type: "object", additionalProperties: false,
  required: ["schema_version", "run_id", "status", "finished_at", "artifacts"],
  properties: {
    schema_version: { const: 1 }, run_id: nonEmptyString,
    /** `no_changes` is valid only for a follow_up run: every finding was answered without a commit. The controller enforces it. */
    status: { enum: ["succeeded", "no_changes", "needs_info", "blocked", "failed", "split_proposed"] },
    finished_at: { type: "string", format: "date-time" },
    artifacts: { type: "object", additionalProperties: { type: "string" } },
    manifest: {
      type: "object", additionalProperties: false,
      required: ["file", "sha256"],
      properties: {
        file: { type: "string", pattern: "^manifest\\.[0-9a-f]{64}\\.json$" },
        sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
    /** Egress proxy denials across the run's stages. Written by the runner parent, so it is absent on the agent's own result. */
    egress_denied_count: { type: "integer", minimum: 0 },
    /**
     * High-risk path rules that a path touched by any commit matched, as the ingest stage found them. Written by the
     * runner parent from ingest's report, replacing anything the agent wrote, so the controller's review risk level
     * never rests on the agent stage alone. Absent when no branch was ingested.
     */
    risk_path_matches: { type: "array", maxItems: MAX_RISK_PATH_PATTERNS + 1, uniqueItems: true, items: riskPathPattern },
  },
} as const;

/** Field names the workflow may report for a rejected artifact; every name comes from the artifact schema, never from model output. */
export const artifactDiagnosticFields = [
  "$", "ambiguous", "questions", "size", "needs_design", "design_reason", "summary", "doc_path", "critical", "findings", "split_needed", "findings[]",
  "findings[].finding_id", "findings[].status", "findings[].evidence", "findings[].rationale",
  "fixed", "status", "details", "checks", "pr", "pr.title", "pr.body",
  "dispositions", "dispositions[]", "dispositions[].finding_id", "dispositions[].status", "dispositions[].evidence",
  "dispositions[].rationale",
] as const;
export const artifactDiagnosticReasons = [
  "missing", "not_object", "not_string", "not_boolean", "not_array", "not_string_array", "empty",
  "invalid_enum", "invalid_format", "invalid_evidence", "no_actionable_text", "duplicate_id", "tool_markup", "unidentified",
] as const;
export const artifactFirstCharClasses = ["empty", "{", "[", "`", "letter", "digit", "other"] as const;
export const artifactJsonTypes = ["object", "array", "string", "number", "boolean", "null"] as const;
export const cliResultSubtypes = ["success", "error_max_turns", "error_during_execution", "error_max_budget_usd", "other"] as const;
export const cliStopReasons = ["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "other"] as const;

/** Non-content termination metadata from the claude CLI result. Free text is never carried. */
export const executionMetadataSchema = {
  type: "object", additionalProperties: false,
  properties: {
    subtype: { enum: [...cliResultSubtypes] },
    num_turns: { type: "integer", minimum: 0 },
    is_error: { type: "boolean" },
    stop_reason: { enum: [...cliStopReasons] },
  },
} as const;

export const failureDiagnosticsSchema = {
  type: "object", additionalProperties: false,
  required: ["phase"],
  properties: {
    phase: { type: "string", minLength: 1, maxLength: 64 },
    stage: { enum: ["parse", "validate"] },
    output_length: { type: "integer", minimum: 0 },
    first_char: { enum: [...artifactFirstCharClasses] },
    ends_with_code_fence: { type: "boolean" },
    json_type: { enum: [...artifactJsonTypes] },
    invalid_field_count: { type: "integer", minimum: 0 },
    invalid_fields: {
      type: "array", maxItems: 10,
      items: {
        type: "object", additionalProperties: false,
        required: ["field", "reason"],
        properties: { field: { enum: [...artifactDiagnosticFields] }, reason: { enum: [...artifactDiagnosticReasons] } },
      },
    },
    execution: executionMetadataSchema,
  },
} as const;

export const runEventSchema = {
  $id: "https://aidd.dev/autopilot/run-event-1.json",
  type: "object", additionalProperties: false,
  required: ["schema_version", "run_id", "type", "occurred_at"],
  properties: {
    schema_version: { const: 1 }, run_id: nonEmptyString,
    type: { enum: ["phase_started", "phase_completed", "retry", "budget_exceeded", "external_failure"] },
    occurred_at: { type: "string", format: "date-time" },
    phase: nonEmptyString,
    details: {
      type: "object", additionalProperties: true,
      properties: { diagnostics: failureDiagnosticsSchema },
    },
  },
} as const;

export const repositoryConfigSchema = {
  $id: "https://aidd.dev/autopilot/repository-config-1.json",
  type: "object", additionalProperties: false,
  required: ["schema_version"],
  properties: {
    schema_version: { const: 1 },
    base_branch: nonEmptyString,
    limits: {
      type: "object", additionalProperties: false,
      properties: {
        max_usd: { type: "number", minimum: 0 },
        max_wall_clock_seconds: { type: "integer", minimum: 1 },
        max_attempts: { type: "integer", minimum: 1 },
        max_usd_by_size: maxUsdBySize,
        /** Runs of this repository that may hold a slot at once. Not a per-task limit, so it never enters a request. */
        max_concurrent_runs: { type: "integer", minimum: 1 },
      },
    },
    /** This repository's own period caps (UTC day and month, USD). They may only narrow the host's caps. */
    budgets: {
      type: "object", additionalProperties: false,
      properties: {
        daily_usd: { type: "number", minimum: 0 },
        monthly_usd: { type: "number", minimum: 0 },
      },
    },
    setup: {
      type: "object", additionalProperties: false,
      properties: {
        commands: { type: "array", maxItems: MAX_SETUP_COMMANDS, items: setupCommand },
        allow_install_scripts: { type: "boolean" },
        timeout_seconds: { type: "integer", minimum: 1 },
      },
    },
    knowledge: {
      type: "object", additionalProperties: false,
      properties: {
        enabled: { type: "boolean" },
        paths: knowledgePaths,
        max_added_lines: knowledgeMaxAddedLines,
        max_bytes: knowledgeMaxBytes,
        max_usd: { type: "number", minimum: 0 },
        /** Open aidd:knowledge pull requests at which dispatch stops proposing more. */
        max_open_pull_requests: { type: "integer", minimum: 1, maximum: 3 },
      },
    },
    verify: {
      type: "object", additionalProperties: false,
      required: ["commands"],
      properties: {
        commands: { type: "array", minItems: 1, maxItems: MAX_VERIFY_COMMANDS, items: verifyCommand },
        timeout_seconds: { type: "integer", minimum: 1 },
      },
    },
    /** Issues the controller opens by itself, on a schedule or when the base branch's CI fails. */
    automations: {
      type: "array", maxItems: MAX_AUTOMATIONS,
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "trigger", "issue"],
        properties: {
          id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$" },
          trigger: {
            type: "object", additionalProperties: false,
            minProperties: 1, maxProperties: 1,
            properties: {
              /** Five fields (minute hour day month weekday), UTC. */
              schedule: {
                type: "object", additionalProperties: false,
                required: ["cron"],
                properties: { cron: { type: "string", minLength: 9, maxLength: 100, pattern: "^[0-9*,/ -]+$" } },
              },
              /** GitHub Actions workflow names whose completed push runs on the base branch are watched. */
              ci_failure: {
                type: "object", additionalProperties: false,
                required: ["workflows"],
                properties: {
                  workflows: { type: "array", minItems: 1, maxItems: 10, uniqueItems: true, items: { ...setupCommand, maxLength: 100 } },
                },
              },
            },
          },
          /** Run without network or secrets on the base commit. Any non-zero exit means "do not open the Issue". */
          preflight: {
            type: "object", additionalProperties: false,
            required: ["commands"],
            properties: {
              commands: { type: "array", minItems: 1, maxItems: 5, items: setupCommand },
              timeout_seconds: { type: "integer", minimum: 1, maximum: 600 },
            },
          },
          issue: {
            type: "object", additionalProperties: false,
            required: ["title_template", "body_template"],
            properties: {
              title_template: { type: "string", minLength: 1, maxLength: 2000 },
              body_template: { type: "string", minLength: 1, maxLength: 2000 },
            },
          },
          limits: {
            type: "object", additionalProperties: false,
            properties: {
              max_fires_per_hour: { type: "integer", minimum: 1, maximum: 12 },
              max_concurrent: { type: "integer", minimum: 1, maximum: 5 },
              max_usd: { type: "number", minimum: 0 },
            },
          },
        },
      },
    },
    /** Follow-up runs on this repository's autopilot pull requests. Values may only narrow the host's. */
    follow_up: {
      type: "object", additionalProperties: false,
      properties: {
        /** Start a follow-up on a trusted "changes requested" review. Defaults to true. */
        review: { type: "boolean" },
        /** Start a follow-up on a failed GitHub Actions run on the pull request head. Defaults to true. */
        ci: { type: "boolean" },
        max_runs_per_pull_request: { type: "integer", minimum: 1 },
        max_usd_per_pull_request: { type: "number", minimum: 0 },
        max_consecutive_failures: { type: "integer", minimum: 1 },
      },
    },
    review_risk: {
      type: "object", additionalProperties: false,
      properties: {
        mode: reviewRiskMode,
        high_risk_paths: { type: "array", maxItems: MAX_RISK_PATH_PATTERNS, items: riskPathPattern },
      },
    },
  },
} as const;

/** Paths that make a pull request high risk whatever the repository declares: the policy file itself. */
export const ALWAYS_HIGH_RISK_PATHS: readonly string[] = [".aidd/autopilot.json"];

/** One line of model-written text that reaches the PR body: bounded, single line, no tool-call markup. */
const riskText = (maxLength: number) => ({
  type: "string", minLength: 1, maxLength,
  // One line with visible text, and no bidi control or zero-width character that could hide or reorder it.
  pattern: `^[^\\u0000-\\u001f\\u007f${invisibleCharacterClass}]*[^\\s\\u0000-\\u001f\\u007f${invisibleCharacterClass}][^\\u0000-\\u001f\\u007f${invisibleCharacterClass}]*$`,
  not: { pattern: toolMarkupPattern },
}) as const;

/**
 * The risk phase's model output: aidd autonomous-review's high-risk areas applied to the branch. Untrusted: the
 * workflow and the controller both validate it, and only its level and these bounded lines are used.
 */
export const riskAssessmentSchema = {
  type: "object", additionalProperties: false,
  required: ["level", "reasons", "checklist"],
  properties: {
    level: { enum: ["low", "high"] },
    reasons: { type: "array", minItems: 1, maxItems: 10, items: riskText(300) },
    checklist: { type: "array", minItems: 1, maxItems: 10, items: riskText(200) },
  },
} as const;

/**
 * The `review_risk` result artifact. `matched_rules` are the policy patterns (or ALWAYS_HIGH_RISK_PATHS entries)
 * that a changed path matched; the workflow computed them without the model. `level` is high when the model said
 * high or any rule matched.
 */
export const reviewRiskSchema = {
  $id: "https://aidd.dev/autopilot/review-risk-1.json",
  type: "object", additionalProperties: false,
  required: ["level", "model", "matched_rules"],
  properties: {
    level: { enum: ["low", "high"] },
    model: riskAssessmentSchema,
    matched_rules: { type: "array", maxItems: MAX_RISK_PATH_PATTERNS + 1, uniqueItems: true, items: riskPathPattern },
  },
} as const;

/**
 * The `harness_verification` result artifact: what the workflow observed when it ran the declared verify
 * commands itself. One run per attempt, commands in declared order up to the first failure. Command output
 * is never carried here; it goes only to the model's fix phase.
 */
export const harnessVerificationSchema = {
  $id: "https://aidd.dev/autopilot/harness-verification-1.json",
  type: "object", additionalProperties: false,
  required: ["runs"],
  properties: {
    runs: {
      type: "array", minItems: 1, maxItems: 10,
      items: {
        type: "object", additionalProperties: false,
        required: ["attempt", "commands"],
        properties: {
          attempt: { type: "integer", minimum: 1 },
          commands: {
            type: "array", minItems: 1, maxItems: MAX_VERIFY_COMMANDS,
            items: {
              type: "object", additionalProperties: false,
              required: ["command", "exit_code", "timed_out", "duration_ms"],
              properties: {
                command: verifyCommand,
                /** null when the command ended on a signal, including the timeout kill. */
                exit_code: { type: ["integer", "null"] },
                timed_out: { type: "boolean" },
                duration_ms: { type: "integer", minimum: 0 },
              },
            },
          },
        },
      },
    },
  },
} as const;

export type RunRequest = FromSchema<typeof runRequestSchema>;
export type RiskAssessment = FromSchema<typeof riskAssessmentSchema>;
export type ReviewRisk = FromSchema<typeof reviewRiskSchema>;
export type HarnessVerification = FromSchema<typeof harnessVerificationSchema>;
export type RunResult = FromSchema<typeof runResultSchema>;
export type RunEvent = FromSchema<typeof runEventSchema>;
export type RepositoryConfig = FromSchema<typeof repositoryConfigSchema>;
export type ArtifactFailureDiagnostics = FromSchema<typeof failureDiagnosticsSchema>;
export type ExecutionMetadata = FromSchema<typeof executionMetadataSchema>;
export type ArtifactDiagnosticField = (typeof artifactDiagnosticFields)[number];
export type ArtifactDiagnosticReason = (typeof artifactDiagnosticReasons)[number];
