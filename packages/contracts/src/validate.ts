import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import addFormatsPlugin from "ajv-formats";
import type { HarnessVerification, RepositoryConfig, ReviewRisk, RiskAssessment, RunEvent, RunRequest, RunResult } from "./schemas.js";
import { harnessVerificationSchema, repositoryConfigSchema, reviewRiskSchema, riskAssessmentSchema, runEventSchema, runRequestSchema, runResultSchema } from "./schemas.js";

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const addFormats = addFormatsPlugin as unknown as (instance: Ajv) => Ajv;
const ajv = addFormats(new Ajv({ allErrors: true, strict: false }));
const validateRequest = ajv.compile<RunRequest>(runRequestSchema);
const validateResult = ajv.compile<RunResult>(runResultSchema);
const validateEvent = ajv.compile<RunEvent>(runEventSchema);
const validateConfig = ajv.compile<RepositoryConfig>(repositoryConfigSchema);
const validateHarness = ajv.compile<HarnessVerification>(harnessVerificationSchema);
const validateRisk = ajv.compile<ReviewRisk>(reviewRiskSchema);
const validateAssessment = ajv.compile<RiskAssessment>(riskAssessmentSchema);

function validate<T>(validator: ValidateFunction<T>, value: unknown): ValidationResult<T> {
  try {
    if (validator(value)) return { ok: true, value };
    return { ok: false, errors: formatErrors(validator.errors) };
  } catch {
    return { ok: false, errors: ["Invalid JSON value"] };
  }
}

function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
}

export const validateRunRequest = (value: unknown): ValidationResult<RunRequest> => {
  const result = validate(validateRequest, value);
  if (!result.ok) return result;
  // The section and the kind go together, so a run is never half follow-up.
  if ((result.value.kind === "follow_up") !== (result.value.follow_up !== undefined)) {
    return { ok: false, errors: ["/follow_up must be present exactly when /kind is follow_up"] };
  }
  return result;
};
export const validateRunResult = (value: unknown): ValidationResult<RunResult> => {
  const result = validate(validateResult, value);
  if (!result.ok) return result;
  const manifest = result.value.manifest;
  if (manifest !== undefined && manifest.file !== `manifest.${manifest.sha256}.json`) {
    return { ok: false, errors: ["/manifest/file must match /manifest/sha256"] };
  }
  return result;
};
export const validateRunEvent = (value: unknown): ValidationResult<RunEvent> => validate(validateEvent, value);
export const validateHarnessVerification = (value: unknown): ValidationResult<HarnessVerification> => validate(validateHarness, value);
export const validateReviewRisk = (value: unknown): ValidationResult<ReviewRisk> => validate(validateRisk, value);
export const validateRiskAssessment = (value: unknown): ValidationResult<RiskAssessment> => validate(validateAssessment, value);
export const validateRepositoryConfig = (value: unknown): ValidationResult<RepositoryConfig> => {
  if (validateConfig(value)) return { ok: true, value };
  return {
    ok: false,
    errors: (validateConfig.errors ?? []).map((error) => {
      const extra = typeof error.params.additionalProperty === "string" ? ` (${error.params.additionalProperty})` : "";
      return `${error.instancePath || "/"} ${error.message ?? "is invalid"}${extra}`;
    }),
  };
};
