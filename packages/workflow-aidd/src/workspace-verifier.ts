export interface WorkspaceVerifier {
  inspectLocal(input: { cwd: string; branch: string }): Promise<{ branch: string; clean: boolean }>;
  verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean>;
  /** Full ids of the commits on HEAD after `base`, oldest first. A follow-up's fixed findings must cite these. */
  commitsSince(input: { cwd: string; base: string }): Promise<string[]>;
}
