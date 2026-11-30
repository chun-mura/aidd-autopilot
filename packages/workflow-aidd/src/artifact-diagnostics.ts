import type {
  ArtifactDiagnosticField,
  ArtifactDiagnosticReason,
  ArtifactFailureDiagnostics,
  ExecutionMetadata,
} from "@aidd-autopilot/contracts";
import { containsToolMarkup, isFindingId } from "./phase-schemas.js";

/**
 * Shape-only description of a rejected artifact. Nothing here copies model output text: the
 * fields are lengths, character classes, JSON types, and names from the artifact schema.
 *
 * Each diagnoser mirrors the type guard of the same phase in workflow.ts and must accept exactly
 * what that guard rejects. workflow.test.ts pins the mirrored cases.
 */
export interface FieldFailure {
  field: ArtifactDiagnosticField;
  reason: ArtifactDiagnosticReason;
}

export type ArtifactDiagnoser = (value: unknown) => FieldFailure[];

type FirstChar = NonNullable<ArtifactFailureDiagnostics["first_char"]>;
type JsonType = NonNullable<ArtifactFailureDiagnostics["json_type"]>;
type JsonObject = Record<string, unknown>;

const maxInvalidFields = 10;

export function parseFailureDiagnostics(phase: string, output: string, metadata?: ExecutionMetadata): ArtifactFailureDiagnostics {
  return { phase, stage: "parse", ...describeOutput(output), ...withExecution(metadata) };
}

export function validateFailureDiagnostics(
  phase: string,
  output: string,
  parsed: unknown,
  failures: FieldFailure[],
  metadata?: ExecutionMetadata,
): ArtifactFailureDiagnostics {
  const fields = distinct(failures.length === 0 ? [fail("$", "unidentified")] : failures);
  return {
    phase,
    stage: "validate",
    ...describeOutput(output),
    json_type: jsonTypeOf(parsed),
    invalid_field_count: fields.length,
    invalid_fields: fields.slice(0, maxInvalidFields),
    ...withExecution(metadata),
  };
}

export function diagnoseTriageArtifact(value: unknown): FieldFailure[] {
  if (!isRecord(value)) return rootFailure();
  return [
    ...requireBoolean(value, "ambiguous", "ambiguous"),
    ...requireStringArray(value, "questions", "questions"),
    ...(value.ambiguous === true && isStringArray(value.questions) && !value.questions.some(hasNonWhitespaceText)
      ? [fail("questions", "no_actionable_text")]
      : []),
    ...toolMarkupFailures(value, "questions", "questions"),
    ...requireOneOf(value, "size", "size", ["S", "M", "L"]),
    ...requireBoolean(value, "needs_design", "needs_design"),
    ...requireString(value, "design_reason", "design_reason"),
    ...toolMarkupFailures(value, "design_reason", "design_reason"),
    ...requireString(value, "summary", "summary"),
  ];
}

export function diagnoseDesignDocumentArtifact(value: unknown): FieldFailure[] {
  return isRecord(value) ? requireString(value, "doc_path", "doc_path") : rootFailure();
}

export function diagnoseDesignReviewArtifact(value: unknown): FieldFailure[] {
  if (!isRecord(value)) return rootFailure();
  return [
    ...requireBoolean(value, "critical", "critical"),
    ...requireStringArray(value, "findings", "findings"),
    ...requireBoolean(value, "split_needed", "split_needed"),
  ];
}

export function diagnoseDesignFixArtifact(value: unknown): FieldFailure[] {
  return isRecord(value) ? requireBoolean(value, "fixed", "fixed") : rootFailure();
}

/** The risk artifact's fields are not in the diagnostic allowlist; a rejected object reports as unidentified. */
export function diagnoseRiskArtifact(value: unknown): FieldFailure[] {
  return isRecord(value) ? [] : rootFailure();
}

export function diagnoseImplementationArtifact(value: unknown): FieldFailure[] {
  return isRecord(value) ? requireString(value, "summary", "summary") : rootFailure();
}

export function diagnoseVerificationArtifact(value: unknown): FieldFailure[] {
  if (!isRecord(value)) return rootFailure();
  return [
    ...requireOneOf(value, "status", "status", ["pass", "fail"]),
    ...requireString(value, "details", "details"),
    ...requireStringArray(value, "checks", "checks"),
    ...(value.status === "pass" && isStringArray(value.checks) && !value.checks.some(hasNonWhitespaceText)
      ? [fail("checks", "no_actionable_text")]
      : []),
    ...toolMarkupFailures(value, "details", "details"),
    ...toolMarkupFailures(value, "checks", "checks"),
  ];
}

export function diagnoseReviewArtifact(value: unknown): FieldFailure[] {
  if (!isRecord(value)) return rootFailure();
  const failures: FieldFailure[] = [];
  if (!Array.isArray(value.findings)) {
    failures.push(fail("findings", value.findings === undefined ? "missing" : "not_array"));
  } else {
    const itemFailures = value.findings.flatMap((finding: unknown) => dispositionFailures(finding));
    failures.push(...itemFailures);
    const ids = value.findings.map((finding: unknown) => (isRecord(finding) ? finding.finding_id : undefined));
    if (itemFailures.length === 0 && new Set(ids).size !== ids.length) failures.push(fail("findings[].finding_id", "duplicate_id"));
  }
  if (!isRecord(value.pr)) {
    failures.push(fail("pr", value.pr === undefined ? "missing" : "not_object"));
  } else {
    failures.push(...requireString(value.pr, "title", "pr.title"), ...requireString(value.pr, "body", "pr.body"));
    failures.push(...toolMarkupFailures(value.pr, "title", "pr.title"), ...toolMarkupFailures(value.pr, "body", "pr.body"));
  }
  return failures;
}

const FOLLOW_UP_FIELDS: Record<string, ArtifactDiagnosticField> = {
  "findings[]": "dispositions[]",
  "findings[].finding_id": "dispositions[].finding_id",
  "findings[].status": "dispositions[].status",
  "findings[].evidence": "dispositions[].evidence",
  "findings[].rationale": "dispositions[].rationale",
};

/** Mirrors isFollowUpArtifact in workflow.ts for the finding ids the request named. */
export function diagnoseFollowUpArtifact(findingIds: readonly string[]): ArtifactDiagnoser {
  return (value: unknown) => {
    if (!isRecord(value)) return rootFailure();
    const failures: FieldFailure[] = [];
    if (!Array.isArray(value.dispositions)) {
      failures.push(fail("dispositions", value.dispositions === undefined ? "missing" : "not_array"));
    } else {
      const itemFailures = value.dispositions.flatMap((entry: unknown) => [
        ...dispositionFailures(entry),
        ...(isRecord(entry) && typeof entry.rationale === "string" && containsToolMarkup(entry.rationale) ? [fail("findings[].rationale", "tool_markup")] : []),
      ]).map((failure) => ({ ...failure, field: FOLLOW_UP_FIELDS[failure.field] ?? failure.field }));
      failures.push(...itemFailures);
      const ids = value.dispositions.map((entry: unknown) => (isRecord(entry) ? entry.finding_id : undefined));
      if (itemFailures.length === 0 && new Set(ids).size !== ids.length) failures.push(fail("dispositions[].finding_id", "duplicate_id"));
      else if (itemFailures.length === 0 && (ids.length !== findingIds.length || !ids.every((id) => typeof id === "string" && findingIds.includes(id)))) {
        failures.push(fail("dispositions", "invalid_format"));
      }
    }
    failures.push(...requireString(value, "summary", "summary"), ...toolMarkupFailures(value, "summary", "summary"));
    return failures;
  };
}

/** Mirrors validateDisposition in review-disposition.ts. */
function dispositionFailures(value: unknown): FieldFailure[] {
  if (!isRecord(value)) return [fail("findings[]", "not_object")];
  const status = value.status;
  const failures = [
    ...requireString(value, "finding_id", "findings[].finding_id"),
    ...(typeof value.finding_id === "string" && value.finding_id.length > 0 && !isFindingId(value.finding_id)
      ? [fail("findings[].finding_id", "invalid_format")]
      : []),
    ...requireOneOf(value, "status", "findings[].status", ["fixed", "deferred", "rejected"]),
  ];
  if (value.evidence !== undefined && !isNonEmptyStringArray(value.evidence)) failures.push(fail("findings[].evidence", "invalid_evidence"));
  failures.push(...optionalString(value, "rationale", "findings[].rationale"));
  if (status === "deferred" && typeof value.rationale === "string" && containsToolMarkup(value.rationale)) {
    failures.push(fail("findings[].rationale", "tool_markup"));
  }
  if (status === "fixed" && value.evidence === undefined) failures.push(fail("findings[].evidence", "missing"));
  if (status !== "fixed" && value.rationale === undefined) failures.push(fail("findings[].rationale", "missing"));
  return failures;
}

function describeOutput(output: string): Pick<ArtifactFailureDiagnostics, "output_length" | "first_char" | "ends_with_code_fence"> {
  return {
    output_length: [...output].length,
    first_char: firstCharClass(output.trimStart().charAt(0)),
    ends_with_code_fence: output.trim().endsWith("```"),
  };
}

function firstCharClass(char: string): FirstChar {
  if (char === "") return "empty";
  if (char === "{" || char === "[" || char === "`") return char;
  if (/\p{L}/u.test(char)) return "letter";
  if (/\p{Nd}/u.test(char)) return "digit";
  return "other";
}

function jsonTypeOf(value: unknown): JsonType {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "object";
}

function withExecution(metadata: ExecutionMetadata | undefined): { execution?: ExecutionMetadata } {
  return metadata === undefined ? {} : { execution: metadata };
}

function distinct(failures: FieldFailure[]): FieldFailure[] {
  const seen = new Set<string>();
  return failures.filter(({ field, reason }) => {
    const key = `${field}:${reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function fail(field: ArtifactDiagnosticField, reason: ArtifactDiagnosticReason): FieldFailure {
  return { field, reason };
}

function rootFailure(): FieldFailure[] {
  return [fail("$", "not_object")];
}

function requireString(source: JsonObject, key: string, field: ArtifactDiagnosticField): FieldFailure[] {
  const value = source[key];
  if (value === undefined) return [fail(field, "missing")];
  if (typeof value !== "string") return [fail(field, "not_string")];
  return value.length === 0 ? [fail(field, "empty")] : [];
}

function optionalString(source: JsonObject, key: string, field: ArtifactDiagnosticField): FieldFailure[] {
  return source[key] === undefined ? [] : requireString(source, key, field);
}

/** Mirrors containsToolMarkup in the guards. Names the field only, never the text. */
function toolMarkupFailures(source: JsonObject, key: string, field: ArtifactDiagnosticField): FieldFailure[] {
  const value = source[key];
  const carriesMarkup = typeof value === "string" ? containsToolMarkup(value)
    : isStringArray(value) && value.some(containsToolMarkup);
  return carriesMarkup ? [fail(field, "tool_markup")] : [];
}

function requireBoolean(source: JsonObject, key: string, field: ArtifactDiagnosticField): FieldFailure[] {
  const value = source[key];
  if (value === undefined) return [fail(field, "missing")];
  return typeof value === "boolean" ? [] : [fail(field, "not_boolean")];
}

function requireStringArray(source: JsonObject, key: string, field: ArtifactDiagnosticField): FieldFailure[] {
  const value = source[key];
  if (value === undefined) return [fail(field, "missing")];
  if (!Array.isArray(value)) return [fail(field, "not_array")];
  return isStringArray(value) ? [] : [fail(field, "not_string_array")];
}

function requireOneOf(source: JsonObject, key: string, field: ArtifactDiagnosticField, allowed: readonly string[]): FieldFailure[] {
  const value = source[key];
  if (value === undefined) return [fail(field, "missing")];
  return typeof value === "string" && allowed.includes(value) ? [] : [fail(field, "invalid_enum")];
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0);
}

function hasNonWhitespaceText(value: string): boolean {
  return value.trim().length > 0;
}
