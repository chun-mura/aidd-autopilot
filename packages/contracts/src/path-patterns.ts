/**
 * Glob-like repository path patterns, shared by the ingest stage (automatically executed paths) and the review
 * risk policy (high-risk paths): `dir/**` (prefix) or an exact path, anchored at the repository root. A pattern
 * whose first path component is `**` also matches the rest of the pattern below any directory. Matched
 * case-insensitively.
 */
export function matchesAnyPattern(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesPattern(path, pattern));
}

export function matchesPattern(path: string, pattern: string): boolean {
  const lowered = path.toLowerCase();
  const normalized = pattern.toLowerCase();
  if (!normalized.startsWith("**/")) return matchesRootPattern(lowered, normalized);
  // Try the rest of the pattern against the path and against every suffix that starts after a "/".
  const rest = normalized.slice(3);
  const segments = lowered.split("/");
  return segments.some((_, index) => matchesRootPattern(segments.slice(index).join("/"), rest));
}

function matchesRootPattern(path: string, pattern: string): boolean {
  if (pattern.endsWith("/**")) return path.startsWith(pattern.slice(0, -2));
  return path === pattern;
}
