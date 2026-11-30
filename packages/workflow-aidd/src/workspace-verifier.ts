export interface WorkspaceVerifier {
  /** `head` is the commit the branch points at, so harness verification can tell whether a later phase committed. */
  inspectLocal(input: { cwd: string; branch: string }): Promise<{ branch: string; clean: boolean; head: string }>;
  verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean>;
  /** Full ids of the commits on HEAD after `base`, oldest first. A follow-up's fixed findings must cite these. */
  commitsSince(input: { cwd: string; base: string }): Promise<string[]>;
  /** True when the base commit resolves and HEAD differs from it only by adding `path`. */
  verifyDesignDocumentOnlyChange(input: { cwd: string; base: string; path: string }): Promise<boolean>;
  /** Every path HEAD changes against the base commit (a full object id), renames as delete plus add. Throws when it cannot tell. */
  changedPaths(input: { cwd: string; base: string }): Promise<string[]>;
}
