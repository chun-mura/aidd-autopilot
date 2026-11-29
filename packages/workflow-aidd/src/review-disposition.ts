import { isFindingId } from "./phase-schemas.js";

export type ReviewDispositionStatus = "fixed" | "deferred" | "rejected";

export interface ReviewDisposition {
  finding_id: string;
  status: ReviewDispositionStatus;
  evidence?: string[];
  rationale?: string;
}

export function validateDisposition(value: unknown): value is ReviewDisposition {
  if (!isRecord(value) || typeof value.finding_id !== "string" || !isFindingId(value.finding_id)) return false;
  if (value.status !== "fixed" && value.status !== "deferred" && value.status !== "rejected") return false;
  if (value.evidence !== undefined && !isNonEmptyStringArray(value.evidence)) return false;
  if (value.rationale !== undefined && (typeof value.rationale !== "string" || value.rationale.length === 0)) return false;

  if (value.status === "fixed") return isNonEmptyStringArray(value.evidence);
  return typeof value.rationale === "string" && value.rationale.length > 0;
}

export function validateDispositions(
  findingIds: readonly string[],
  dispositions: readonly unknown[],
): dispositions is ReviewDisposition[] {
  if (new Set(findingIds).size !== findingIds.length || findingIds.some((id) => id.length === 0)) return false;
  if (!dispositions.every(validateDisposition)) return false;
  const dispositionIds = dispositions.map((disposition) => disposition.finding_id);
  return new Set(dispositionIds).size === dispositionIds.length
    && dispositionIds.length === findingIds.length
    && dispositionIds.every((id) => findingIds.includes(id));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0);
}
