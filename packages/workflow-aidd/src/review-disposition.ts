export type ReviewDispositionStatus = "fixed" | "deferred" | "rejected";

export interface ReviewDisposition {
  finding_id: string;
  status: ReviewDispositionStatus;
  evidence?: string[];
  rationale?: string;
  tracking_url?: string;
}

export function validateDisposition(value: unknown): value is ReviewDisposition {
  if (!isRecord(value) || typeof value.finding_id !== "string" || value.finding_id.length === 0) return false;
  if (value.status !== "fixed" && value.status !== "deferred" && value.status !== "rejected") return false;
  if (value.evidence !== undefined && !isNonEmptyStringArray(value.evidence)) return false;
  if (value.rationale !== undefined && (typeof value.rationale !== "string" || value.rationale.length === 0)) return false;
  if (value.tracking_url !== undefined && (typeof value.tracking_url !== "string" || !isHttpUrl(value.tracking_url))) return false;

  if (value.status === "fixed") return isNonEmptyStringArray(value.evidence);
  if (value.status === "deferred") return typeof value.rationale === "string" && value.rationale.length > 0
    && typeof value.tracking_url === "string" && isHttpUrl(value.tracking_url);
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

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}
