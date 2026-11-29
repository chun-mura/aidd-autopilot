/**
 * Output schemas for each phase artifact. The claude CLI receives the schema through --json-schema
 * and returns schema-conforming output in structured_output.
 *
 * Each schema must reject every value its guard in workflow.ts rejects. Rules JSON Schema cannot
 * state (unique finding ids, URL parsing) stay only in the guards, which still run on the parsed
 * value, so a schema that accepts more than its guard is never the last check.
 */
export type JsonSchema = Record<string, unknown>;

const nonEmptyString = { type: "string", minLength: 1 };
const stringArray = { type: "array", items: { type: "string" } };
// Matches hasNonWhitespaceText in workflow.ts: JavaScript \S is the complement of the whitespace trim() removes.
const containsNonWhitespaceText = { type: "array", contains: { type: "string", pattern: "\\S" } };

const triageSchema: JsonSchema = {
  type: "object",
  required: ["ambiguous", "questions", "size", "summary"],
  properties: {
    ambiguous: { type: "boolean" },
    questions: stringArray,
    size: { enum: ["S", "M", "L"] },
    summary: nonEmptyString,
  },
  if: { properties: { ambiguous: { const: true } }, required: ["ambiguous"] },
  then: { properties: { questions: containsNonWhitespaceText } },
};

const designGenerateSchema: JsonSchema = {
  type: "object",
  required: ["doc_path"],
  properties: { doc_path: nonEmptyString },
};

const designReviewSchema: JsonSchema = {
  type: "object",
  required: ["critical", "findings"],
  properties: { critical: { type: "boolean" }, findings: stringArray },
};

const designFixSchema: JsonSchema = {
  type: "object",
  required: ["fixed"],
  properties: { fixed: { type: "boolean" } },
};

const implementSchema: JsonSchema = {
  type: "object",
  required: ["summary"],
  properties: { summary: nonEmptyString },
};

const verifySchema: JsonSchema = {
  type: "object",
  required: ["status", "details", "checks"],
  properties: {
    status: { enum: ["pass", "fail"] },
    details: nonEmptyString,
    checks: stringArray,
  },
  if: { properties: { status: { const: "pass" } }, required: ["status"] },
  then: { properties: { checks: containsNonWhitespaceText } },
};

const reviewDispositionSchema: JsonSchema = {
  type: "object",
  required: ["finding_id", "status"],
  properties: {
    finding_id: nonEmptyString,
    status: { enum: ["fixed", "deferred", "rejected"] },
    evidence: { type: "array", minItems: 1, items: nonEmptyString },
    rationale: nonEmptyString,
    // Only the http(s) prefix is expressible here; isHttpUrl in review-disposition.ts still parses it.
    tracking_url: { type: "string", pattern: "^https?://\\S+$" },
  },
  allOf: [
    { if: { properties: { status: { const: "fixed" } }, required: ["status"] }, then: { required: ["evidence"] } },
    { if: { properties: { status: { const: "deferred" } }, required: ["status"] }, then: { required: ["rationale", "tracking_url"] } },
    { if: { properties: { status: { const: "rejected" } }, required: ["status"] }, then: { required: ["rationale"] } },
  ],
};

const reviewSchema: JsonSchema = {
  type: "object",
  required: ["findings", "pr"],
  properties: {
    // Finding ids must be unique and match one disposition each; validateDispositions enforces that.
    findings: { type: "array", items: reviewDispositionSchema },
    pr: {
      type: "object",
      required: ["title", "body"],
      properties: { title: nonEmptyString, body: nonEmptyString },
    },
  },
};

const phaseSchemas: Record<string, JsonSchema> = {
  triage: triageSchema,
  "design-generate": designGenerateSchema,
  "design-review": designReviewSchema,
  "design-fix": designFixSchema,
  implement: implementSchema,
  verify: verifySchema,
  review: reviewSchema,
};

/** Maps a workflow phase such as "verify-2" or "design-review-1" onto the schema of its artifact. */
export function schemaForPhase(phase: string): JsonSchema {
  const schema = phaseSchemas[phase.replace(/-\d+$/, "")];
  if (schema === undefined) throw new Error(`No output schema for phase ${phase}`);
  return schema;
}
