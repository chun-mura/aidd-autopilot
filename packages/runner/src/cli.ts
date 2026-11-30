import { Readable } from "node:stream";
import { seedClaudeConfig } from "./config-seed.js";
import { isObjectId } from "./git.js";
import { InvalidRunRequestError, Runner, type WorkflowProcess } from "./runner.js";
import { EnvelopeError, readStdinEnvelope } from "./stdin-envelope.js";

/**
 * Agent-stage entry point, run as root inside the agent container. The model credential arrives
 * as one JSON line on stdin; it is never read from argv or from the container environment.
 * The workflow child gets an explicit, minimal environment, and runs as the workflow identity.
 */

/** Names the workflow reads its model credential from. Only the name is in the environment. */
export const WORKFLOW_MODEL_TOKEN = "AIDD_WORKFLOW_MODEL_TOKEN";
export const WORKFLOW_MODEL_ENV = "AIDD_WORKFLOW_MODEL_ENV";
const MODEL_CREDENTIAL_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
const WORKFLOW_PASSTHROUGH = [
  "HOME", "CLAUDE_CONFIG_DIR", "TMPDIR", "LANG", "LC_ALL",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "no_proxy",
  "AIDD_AUTOPILOT_SHADOW",
  // Set only for a repository with a declared setup: where the deps stage left the Go and pip caches.
  "GOPATH", "GOMODCACHE", "GOCACHE", "GOTMPDIR", "GOPROXY", "PIP_CACHE_DIR",
  // The pinned base commit (an object id, not a credential). A split proposal's design-only check compares against it.
  "AIDD_RUNNER_BASE_SHA",
] as const;
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const ENVELOPE_MAX_BYTES = 16 * 1024;
const ENVELOPE_TIMEOUT_MS = 30_000;

export async function runCli(
  arguments_: string[],
  environment: NodeJS.ProcessEnv = process.env,
  stdin: Readable = process.stdin,
): Promise<number> {
  const requestPath = requestArgument(arguments_);
  if (requestPath === undefined) {
    process.stderr.write("Usage: runner --request <path>\n");
    return 2;
  }

  try {
    const credentials = await readStdinEnvelope(stdin, ["model_token"], {
      maxBytes: ENVELOPE_MAX_BYTES,
      timeoutMs: ENVELOPE_TIMEOUT_MS,
    });
    const workflow = workflowProcess(environment, credentials.model_token ?? "");
    const artifactDirectory = environment.AIDD_RUNNER_ARTIFACT_DIR;
    const workflowIdentity = workflowIdentityFromEnvironment(environment);
    const baseSha = requiredBaseSha(environment);
    const seedDirectory = environment.AIDD_RUNNER_CONFIG_SEED;
    const configDirectory = environment.CLAUDE_CONFIG_DIR;
    if (seedDirectory !== undefined && configDirectory !== undefined) {
      await seedClaudeConfig(seedDirectory, configDirectory);
    }
    const result = await new Runner(workflow, {
      ...(artifactDirectory === undefined ? {} : { artifactDirectory }),
      ...(workflowIdentity === undefined ? {} : { workflowIdentity }),
      baseSha,
    }).execute(requestPath);
    return result.failure === undefined ? 0 : 3;
  } catch (error: unknown) {
    if (error instanceof InvalidRunRequestError) return 2;
    // Envelope errors name the field and rule only; they never include the input.
    if (error instanceof EnvelopeError) {
      process.stderr.write(`Runner input is invalid: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function requiredBaseSha(environment: NodeJS.ProcessEnv): string {
  const baseSha = environment.AIDD_RUNNER_BASE_SHA;
  if (baseSha === undefined || !isObjectId(baseSha)) throw new Error("AIDD_RUNNER_BASE_SHA must be a full commit id");
  return baseSha;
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

function workflowProcess(environment: NodeJS.ProcessEnv, modelToken: string): WorkflowProcess {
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

  const modelEnvironment = environment.AIDD_RUNNER_MODEL_ENV ?? "CLAUDE_CODE_OAUTH_TOKEN";
  if (!(MODEL_CREDENTIAL_NAMES as readonly string[]).includes(modelEnvironment)) {
    throw new Error("AIDD_RUNNER_MODEL_ENV must name a supported model credential");
  }
  if (modelToken.length === 0) throw new Error("Model credential is required");

  // Explicit allowlist: nothing else from the container environment reaches the workflow.
  const workflowEnvironment: NodeJS.ProcessEnv = {
    PATH: environment.PATH ?? DEFAULT_PATH,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    [WORKFLOW_MODEL_ENV]: modelEnvironment,
    [WORKFLOW_MODEL_TOKEN]: modelToken,
  };
  for (const name of WORKFLOW_PASSTHROUGH) {
    const value = environment[name];
    if (value !== undefined) workflowEnvironment[name] = value;
  }
  return { command, arguments: arguments_, environment: workflowEnvironment };
}

process.exitCode = await runCli(process.argv.slice(2));
