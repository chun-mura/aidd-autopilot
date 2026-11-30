/**
 * Knowledge files (Issue #30): documents a run may propose additions to through a separate, reviewed pull request.
 * Every package that decides what a knowledge file is (repository config, workflow, ingest, controller) uses these
 * rules, so the check that wrote a branch and the check that verifies it cannot drift apart.
 */

/** Name of the knowledge proposal's thin bundle next to branch.bundle. */
export const KNOWLEDGE_BUNDLE_FILE = "knowledge.bundle";

/** The knowledge branch is derived from the work branch, so a retry's new work branch gets a new knowledge branch too. */
export function knowledgeBranchFor(workBranch: string): string {
  return `${workBranch}-knowledge`;
}

/**
 * A knowledge file path: relative `.md` path of plain components that start with a letter or digit. Components that
 * start with a dot (`.claude`, `.github`, `.aidd`, `.envrc` …) never match, so no knowledge file is ever an
 * automatically executed path, and the name is safe to print in a pull request body.
 */
const KNOWLEDGE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.md$/;
const DOCS_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_PATTERN_LENGTH = 200;

/**
 * Why a `knowledge.paths` entry is refused, or undefined. Allowed forms: `CLAUDE.md`, `AGENTS.md`, an exact `.md`
 * path under `docs/`, or a `docs/` directory pattern ending in `/**` (`docs/**`, `docs/agents/**`).
 */
export function knowledgePathPatternProblem(pattern: string): string | undefined {
  if (pattern === "CLAUDE.md" || pattern === "AGENTS.md") return undefined;
  if (pattern.length > MAX_PATTERN_LENGTH) return "is too long";
  if (!pattern.startsWith("docs/")) return "must be CLAUDE.md, AGENTS.md, or a pattern under docs/";
  const components = pattern.split("/");
  const directoryPattern = components.at(-1) === "**";
  const named = directoryPattern ? components.slice(0, -1) : components;
  if (!named.every((component) => DOCS_COMPONENT.test(component))) {
    return "may only contain plain path components (no '..', '.', leading dots, or wildcards other than a final /**)";
  }
  if (!directoryPattern && !KNOWLEDGE_FILE.test(pattern)) return "must name a .md file or end with /**";
  return undefined;
}

/** True when `path` is a knowledge file that one of `patterns` allows. Matching is case-sensitive. */
export function isKnowledgeFile(path: string, patterns: readonly string[]): boolean {
  if (!KNOWLEDGE_FILE.test(path)) return false;
  return patterns.some((pattern) => pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern);
}
