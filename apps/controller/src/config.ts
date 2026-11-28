import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface ControllerConfig {
  repositories: string[];
  controllerGithubToken: string;
  runnerGithubToken: string;
  runnerModelToken: string;
  runnerModelAuthMode: "oauth" | "api_key";
  runnerImage: string;
  repositoryWorkspaces: Record<string, string>;
  dataDirectory: string;
  egress: "allowlist" | "open";
  egressAllowlist: string[];
  proxyImage: string;
  containerRuntime: string;
  containerMemory: string;
  containerPidsLimit: number;
  limits: {
    max_usd: number;
    max_wall_clock_seconds: number;
    max_attempts: number;
  };
}

const DIGEST_PINNED_IMAGE = /^(?:sha256:[0-9a-f]{64}|[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[A-Za-z0-9_.-]+)?@sha256:[0-9a-f]{64})$/;
const DOMAIN = /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

export async function loadConfig(path: string): Promise<ControllerConfig> {
  let value: unknown;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile()) throw new Error("Controller config must be a regular file");
      if ((metadata.mode & 0o777) !== 0o600) throw new Error("Controller config must have mode 0600");
      if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) {
        throw new Error("Controller config must be owned by the controller user");
      }
      value = JSON.parse(await file.readFile("utf8")) as unknown;
    } finally {
      await file.close();
    }
  } catch (error: unknown) {
    if (error instanceof Error && (error.message.includes("regular file") || error.message.includes("mode 0600") || error.message.includes("owned by"))) throw error;
    throw new Error("Controller config must be valid JSON", { cause: error });
  }
  if (!isRecord(value)) throw new Error("Controller config must be an object");

  const repositories = stringArray(value.repositories, "repositories");
  if (repositories.length === 0 || !repositories.every(isRepository)) throw new Error("At least one valid repository is required");
  const repositoryWorkspaces = workspaceMappings(value.repository_workspaces, repositories);
  const controllerGithubToken = credential(value.controller_github_token, "controller GitHub credential");
  const runnerGithubToken = credential(value.runner_github_token, "runner GitHub credential");
  const runnerModelToken = credential(value.runner_model_token, "runner model credential");
  const runnerModelAuthMode = value.runner_model_auth_mode;
  if (runnerModelAuthMode !== "oauth" && runnerModelAuthMode !== "api_key") {
    throw new Error("runner_model_auth_mode must be oauth or api_key");
  }
  if (controllerGithubToken === runnerGithubToken) {
    throw new Error("Controller and runner GitHub credentials must be separate");
  }
  const runnerImage = string(value.runner_image, "runner_image");
  if (!DIGEST_PINNED_IMAGE.test(runnerImage)) throw new Error("runner_image must use an immutable sha256 digest");
  const dataDirectory = absolutePath(value.data_directory, "data_directory");
  const proxyImage = string(value.proxy_image, "proxy_image");
  if (!DIGEST_PINNED_IMAGE.test(proxyImage)) throw new Error("proxy_image must use an immutable sha256 digest");
  const containerRuntime = await executablePath(value.container_runtime, "container_runtime");
  const egress = value.egress ?? "allowlist";
  if (egress !== "allowlist" && egress !== "open") throw new Error("egress must be allowlist or open");
  if (egress === "open" && value.allow_open_egress !== true) {
    throw new Error("egress=open requires allow_open_egress: true");
  }
  const egressAllowlist = value.egress_allowlist === undefined ? [] : stringArray(value.egress_allowlist, "egress_allowlist");
  if (!egressAllowlist.every((domain) => DOMAIN.test(domain))) throw new Error("egress_allowlist contains an invalid domain");

  return {
    repositories,
    controllerGithubToken,
    runnerGithubToken,
    runnerModelToken,
    runnerModelAuthMode,
    runnerImage,
    repositoryWorkspaces,
    dataDirectory,
    egress,
    egressAllowlist,
    proxyImage,
    containerRuntime,
    containerMemory: memoryLimit(value.container_memory),
    containerPidsLimit: optionalPositiveInteger(value.container_pids_limit, 512, "container_pids_limit"),
    limits: {
      max_usd: optionalNonNegativeNumber(value.max_usd_per_task, 10, "max_usd_per_task"),
      max_wall_clock_seconds: optionalPositiveInteger(value.max_wall_clock_seconds, 7200, "max_wall_clock_seconds"),
      max_attempts: optionalPositiveInteger(value.max_attempts, 2, "max_attempts"),
    },
  };
}

export function assertProductionReleaseConfig(config: ControllerConfig): void {
  if (config.egress !== "allowlist") throw new Error("Production dispatch requires egress allowlist mode");
  if (!DIGEST_PINNED_IMAGE.test(config.runnerImage) || !DIGEST_PINNED_IMAGE.test(config.proxyImage)) {
    throw new Error("Production dispatch requires immutable runner and proxy image digests");
  }
  if (!isAbsolute(config.containerRuntime)) throw new Error("Production dispatch requires an absolute container runtime");
}

async function executablePath(value: unknown, name: string): Promise<string> {
  const declared = absolutePath(value, name);
  try {
    const canonical = await realpath(declared);
    if (!(await stat(canonical)).isFile()) throw new Error("not a file");
    await access(canonical, constants.X_OK);
    return canonical;
  } catch (error: unknown) {
    throw new Error(`${name} must be an executable file`, { cause: error });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function credential(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required`);
  return value;
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.length > 0)) {
    throw new Error(`${name} must be a non-empty string array`);
  }
  return [...new Set(value)];
}

function isRepository(value: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(value);
}

function workspaceMappings(value: unknown, repositories: readonly string[]): Record<string, string> {
  if (!isRecord(value)) throw new Error("repository_workspaces must provide a workspace mapping for every repository");
  const configured = Object.keys(value).sort();
  const expected = [...repositories].sort();
  if (configured.length !== expected.length || configured.some((repository, index) => repository !== expected[index])) {
    throw new Error("repository_workspaces must provide exactly one workspace mapping for every repository");
  }
  const mappings = Object.fromEntries(repositories.map((repository) => [
    repository,
    absolutePath(value[repository], `repository_workspaces.${repository}`),
  ]));
  if (new Set(Object.values(mappings)).size !== repositories.length) {
    throw new Error("Each repository workspace mapping must use a distinct path");
  }
  return mappings;
}

function absolutePath(value: unknown, name: string): string {
  const path = string(value, name);
  if (!isAbsolute(path)) throw new Error(`${name} must be absolute`);
  return path;
}

function optionalString(value: unknown, fallback: string): string {
  return value === undefined ? fallback : string(value, "configuration value");
}

function memoryLimit(value: unknown): string {
  const limit = optionalString(value, "4g");
  if (!/^[1-9][0-9]*(?:[bkmg])?$/i.test(limit)) throw new Error("container_memory must be a positive Docker memory limit");
  return limit;
}

function optionalNonNegativeNumber(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  return value;
}

function optionalPositiveInteger(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`${name} must be a positive integer`);
  return value as number;
}
