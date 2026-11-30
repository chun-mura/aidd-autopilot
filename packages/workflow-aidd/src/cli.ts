import { ClaudeCodeExecutor, takeModelCredential } from "./claude-executor.js";
import { GitKnowledgeWriter } from "./git-knowledge-writer.js";
import { GitWorkspaceVerifier } from "./git-workspace-verifier.js";
import { runWorkflowProcess } from "./workflow.js";

// Take the model credential before anything else runs; it leaves this process's environment here.
const modelCredential = takeModelCredential(process.env);

process.exitCode = await runWorkflowProcess(
  process.stdin,
  process.stdout,
  process.stderr,
  new ClaudeCodeExecutor({ ...(modelCredential === undefined ? {} : { modelCredential }) }),
  new GitWorkspaceVerifier(),
  new GitKnowledgeWriter(),
);
