import { ClaudeCodeExecutor } from "./claude-executor.js";
import { GitWorkspaceVerifier } from "./git-workspace-verifier.js";
import { runWorkflowProcess } from "./workflow.js";

process.exitCode = await runWorkflowProcess(
  process.stdin,
  process.stdout,
  process.stderr,
  new ClaudeCodeExecutor(),
  new GitWorkspaceVerifier(),
);
