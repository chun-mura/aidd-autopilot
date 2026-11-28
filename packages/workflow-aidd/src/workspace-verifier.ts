export interface WorkspaceVerifier {
  inspectLocal(input: { cwd: string; branch: string }): Promise<{ branch: string; clean: boolean }>;
  verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean>;
}
