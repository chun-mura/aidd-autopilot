import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import addFormatsPlugin from "ajv-formats";
import type { RunEvent, RunRequest, RunResult } from "./schemas.js";
import { runEventSchema, runRequestSchema, runResultSchema } from "./schemas.js";

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const addFormats = addFormatsPlugin as unknown as (instance: Ajv) => Ajv;
const ajv = addFormats(new Ajv({ allErrors: true, strict: false }));
const validateRequest = ajv.compile<RunRequest>(runRequestSchema);
const validateResult = ajv.compile<RunResult>(runResultSchema);
const validateEvent = ajv.compile<RunEvent>(runEventSchema);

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

export const validateRunRequest = (value: unknown): ValidationResult<RunRequest> => validate(validateRequest, value);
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
