export interface WorkspaceState {
  branch: string;
  clean: boolean;
  remoteBranchPushed: boolean;
}

export interface WorkspaceVerifier {
  inspect(input: { cwd: string; branch: string }): Promise<WorkspaceState>;
  verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean>;
}
