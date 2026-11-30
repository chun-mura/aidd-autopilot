/**
 * Output schemas for each phase artifact. The claude CLI receives the schema through --json-schema
 * and returns schema-conforming output in structured_output.
 *
 * Each schema must reject every value its guard in workflow.ts rejects. Rules JSON Schema cannot
 * state (unique finding ids, URL parsing) stay only in the guards, which still run on the parsed
 * value, so a schema that accepts more than its guard is never the last check.
 */
export type JsonSchema = Record<string, unknown>;

/**
 * Tool-call markup that leaked into model text, such as the closing tags of a tool call. Free text that
 * reaches a PR body, an Issue comment, or validation_summary must not carry it. Matches containsToolMarkup.
 */
export const toolMarkupPattern = "</?(?:antml:)?(?:invoke|parameter|function_calls)\\b";

export function containsToolMarkup(text: string): boolean {
  return new RegExp(toolMarkupPattern).test(text);
}

/**
 * Finding ids are copied into the PR body (the "## 保留した指摘" list), so they are limited to a short
 * token. Used by the schema pattern, the guard in review-disposition.ts, and the diagnostics.
 */
export const findingIdPattern = "^[A-Za-z0-9_.-]{1,64}$";

export function isFindingId(value: string): boolean {
  return new RegExp(findingIdPattern).test(value);
}

const stringArray = { type: "array", items: { type: "string" } };
const nonEmptyString = { type: "string", minLength: 1 };
const publishedText = { ...nonEmptyString, not: { pattern: toolMarkupPattern } };
const publishedTextArray = { type: "array", items: { type: "string", not: { pattern: toolMarkupPattern } } };
// Matches hasNonWhitespaceText in workflow.ts: JavaScript \S is the complement of the whitespace trim() removes.
const containsNonWhitespaceText = { type: "array", contains: { type: "string", pattern: "\\S" } };

const triageSchema: JsonSchema = {
  type: "object",
  required: ["ambiguous", "questions", "size", "needs_design", "design_reason", "summary"],
  properties: {
    ambiguous: { type: "boolean" },
    questions: publishedTextArray,
    size: { enum: ["S", "M", "L"] },
    needs_design: { type: "boolean" },
    design_reason: publishedText,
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
  // split_needed is required in every round, without conditional keywords (claude --json-schema support for
  // if/then is unverified). The workflow reads it only from the final round (critical false).
  required: ["critical", "findings", "split_needed"],
  properties: { critical: { type: "boolean" }, findings: stringArray, split_needed: { type: "boolean" } },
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
    details: publishedText,
    checks: publishedTextArray,
  },
  if: { properties: { status: { const: "pass" } }, required: ["status"] },
  then: { properties: { checks: containsNonWhitespaceText } },
};

const reviewDispositionSchema: JsonSchema = {
  type: "object",
  required: ["finding_id", "status"],
  properties: {
    finding_id: { type: "string", pattern: findingIdPattern },
    status: { enum: ["fixed", "deferred", "rejected"] },
    evidence: { type: "array", minItems: 1, items: nonEmptyString },
    rationale: nonEmptyString,
  },
  allOf: [
    { if: { properties: { status: { const: "fixed" } }, required: ["status"] }, then: { required: ["evidence"] } },
    { if: { properties: { status: { const: "deferred" } }, required: ["status"] }, then: { required: ["rationale"], properties: { rationale: publishedText } } },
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
      properties: { title: publishedText, body: publishedText },
    },
  },
};

/** aidd:knowledge-proposal's output. Placement, evidence ids, and limits are checked by planKnowledge in knowledge.ts. */
const knowledgeSchema: JsonSchema = {
  type: "object",
  required: ["proposals", "summary"],
  properties: {
    proposals: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        required: ["path", "rationale", "evidence", "change"],
        properties: {
          path: nonEmptyString,
          rationale: publishedText,
          evidence: { type: "array", minItems: 1, items: { type: "string", pattern: findingIdPattern } },
          change: { type: "string", not: { pattern: toolMarkupPattern } },
        },
      },
    },
    summary: { ...publishedText, maxLength: 2000, pattern: "\\S" },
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
  knowledge: knowledgeSchema,
};

/** Maps a workflow phase such as "verify-2" or "design-review-1" onto the schema of its artifact. */
export function schemaForPhase(phase: string): JsonSchema {
  const schema = phaseSchemas[phase.replace(/-\d+$/, "")];
  if (schema === undefined) throw new Error(`No output schema for phase ${phase}`);
  return schema;
}
