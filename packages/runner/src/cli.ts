import { InvalidRunRequestError, Runner, type Workflow } from "./runner.js";

export async function runCli(
  arguments_: string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const requestPath = requestArgument(arguments_);
  if (requestPath === undefined) {
    process.stderr.write("Usage: runner --request <path>\n");
    return 2;
  }

  try {
    const workflow = await loadWorkflow(environment.AIDD_RUNNER_WORKFLOW_MODULE);
    const result = await new Runner(workflow).execute(requestPath);
    return result.failure?.code === "invalid_workflow_result" ? 3 : 0;
  } catch (error: unknown) {
    if (error instanceof InvalidRunRequestError) return 2;
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function requestArgument(arguments_: string[]): string | undefined {
  const requestIndex = arguments_.indexOf("--request");
  if (requestIndex < 0) return undefined;
  const requestPath = arguments_[requestIndex + 1];
  return requestPath === undefined || requestPath.length === 0 ? undefined : requestPath;
}

async function loadWorkflow(moduleSpecifier: string | undefined): Promise<Workflow> {
  if (moduleSpecifier === undefined || moduleSpecifier.length === 0) {
    throw new Error("AIDD_RUNNER_WORKFLOW_MODULE is required");
  }

  const loaded = await import(moduleSpecifier) as { default?: unknown; workflow?: unknown };
  const candidate = loaded.workflow ?? loaded.default;
  if (!isWorkflow(candidate)) throw new Error("Workflow module must export a workflow with run(context)");
  return candidate;
}

function isWorkflow(value: unknown): value is Workflow {
  return typeof value === "object"
    && value !== null
    && "run" in value
    && typeof value.run === "function";
}

process.exitCode = await runCli(process.argv.slice(2));
