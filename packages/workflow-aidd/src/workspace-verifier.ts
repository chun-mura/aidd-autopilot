export interface WorkspaceVerifier {
  inspectLocal(input: { cwd: string; branch: string }): Promise<{ branch: string; clean: boolean }>;
  verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean>;
  /** True when the base commit resolves and HEAD differs from it only by adding `path`. */
  verifyDesignDocumentOnlyChange(input: { cwd: string; base: string; path: string }): Promise<boolean>;
}
