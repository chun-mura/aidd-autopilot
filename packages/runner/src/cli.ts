import { InvalidRunRequestError, Runner, type WorkflowProcess } from "./runner.js";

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
    const workflow = workflowProcess(environment);
    const artifactDirectory = environment.AIDD_RUNNER_ARTIFACT_DIR;
    const workflowIdentity = workflowIdentityFromEnvironment(environment);
    const result = await new Runner(workflow, {
      ...(artifactDirectory === undefined ? {} : { artifactDirectory }),
      ...(workflowIdentity === undefined ? {} : { workflowIdentity }),
    }).execute(requestPath);
    return result.failure === undefined ? 0 : 3;
  } catch (error: unknown) {
    if (error instanceof InvalidRunRequestError) return 2;
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function workflowIdentityFromEnvironment(environment: NodeJS.ProcessEnv): { uid: number; gid: number } | undefined {
  const rawUid = environment.AIDD_RUNNER_WORKFLOW_UID;
  const rawGid = environment.AIDD_RUNNER_WORKFLOW_GID;
  if (rawUid === undefined && rawGid === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(rawUid ?? "") || !/^[1-9][0-9]*$/.test(rawGid ?? "")) {
    throw new Error("Runner workflow UID and GID must be positive integers");
  }
  return { uid: Number(rawUid), gid: Number(rawGid) };
}

function requestArgument(arguments_: string[]): string | undefined {
  const requestIndex = arguments_.indexOf("--request");
  if (requestIndex < 0) return undefined;
  const requestPath = arguments_[requestIndex + 1];
  return requestPath === undefined || requestPath.length === 0 ? undefined : requestPath;
}

function workflowProcess(environment: NodeJS.ProcessEnv): WorkflowProcess {
  const command = environment.AIDD_RUNNER_WORKFLOW_COMMAND;
  if (command === undefined || command.length === 0) {
    throw new Error("AIDD_RUNNER_WORKFLOW_COMMAND is required");
  }

  const serializedArguments = environment.AIDD_RUNNER_WORKFLOW_ARGUMENTS ?? "[]";
  let arguments_: unknown;
  try {
    arguments_ = JSON.parse(serializedArguments);
  } catch {
    throw new Error("AIDD_RUNNER_WORKFLOW_ARGUMENTS must be a JSON string array");
  }
  if (!Array.isArray(arguments_) || !arguments_.every((argument) => typeof argument === "string")) {
    throw new Error("AIDD_RUNNER_WORKFLOW_ARGUMENTS must be a JSON string array");
  }

  const workflowEnvironment = { ...environment };
  for (const name of [
    "AIDD_RUNNER_ARTIFACT_DIR",
    "AIDD_RUNNER_WORKFLOW_UID",
    "AIDD_RUNNER_WORKFLOW_GID",
    "AIDD_RUNNER_WORKFLOW_COMMAND",
    "AIDD_RUNNER_WORKFLOW_ARGUMENTS",
    "AIDD_RUNNER_GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]) delete workflowEnvironment[name];
  return { command, arguments: arguments_, environment: workflowEnvironment };
}

process.exitCode = await runCli(process.argv.slice(2));
