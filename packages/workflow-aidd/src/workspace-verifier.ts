export interface WorkspaceState {
  branch: string;
  clean: boolean;
  remoteBranchPushed: boolean;
}

export interface WorkspaceVerifier {
  inspectLocal(input: { cwd: string; branch: string }): Promise<Omit<WorkspaceState, "remoteBranchPushed">>;
  inspect(input: { cwd: string; branch: string }): Promise<WorkspaceState>;
  verifyDesignDocument(input: { cwd: string; branch: string; path: string }): Promise<boolean>;
  publishBranch(input: { cwd: string; branch: string; repository: string }): Promise<void>;
}
