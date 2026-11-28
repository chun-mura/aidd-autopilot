/** Reconciliation failures before this count end the run as blocked instead of retrying forever. */
export const MAX_TRANSIENT_FAILURES = 5;

/**
 * A GitHub 4xx that retrying cannot fix (validation, missing permission, gone resource).
 * 408, 429, and 403 are excluded: they are timeouts or rate limits that a later tick can clear.
 */
export function isPermanentFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  const status = (error as { status: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && ![403, 408, 429].includes(status);
}
