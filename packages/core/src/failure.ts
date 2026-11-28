/** Reconciliation failures before this count end the run as blocked instead of retrying forever. */
export const MAX_TRANSIENT_FAILURES = 5;

/**
 * A failure that a later attempt cannot fix: the container runtime is missing, a run's container
 * vanished, or a stage produced a result that will never become valid. Core ends the run as blocked.
 */
export class PermanentRunnerError extends Error {
  readonly permanent = true;

  constructor(message: string) {
    super(message);
    this.name = "PermanentRunnerError";
  }
}

/**
 * A GitHub 4xx that retrying cannot fix (validation, missing permission, gone resource).
 * 408, 429, and 403 are excluded: they are timeouts or rate limits that a later tick can clear.
 */
export function isPermanentFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { permanent?: unknown }).permanent === true) return true;
  if (!("status" in error)) return false;
  const status = (error as { status: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && ![403, 408, 429].includes(status);
}
