import { createHash } from "node:crypto";
import { join } from "node:path";

// The workspace directory of one execution. The controller creates it and prune removes it, so both
// derive the name from this one function.
export function workspacePathFor(workspaceRoot: string, executionId: string): string {
  const digest = createHash("sha256").update(executionId).digest("hex").slice(0, 16);
  const prefix = executionId.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 48) || "run";
  return join(workspaceRoot, `${prefix}-${digest}`);
}
