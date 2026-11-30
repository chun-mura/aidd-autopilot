import { createPrivateKey, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import {
  DEFAULT_HOST_AUTOMATION_LIMITS,
  DEFAULT_RUN_ARTIFACT_LIMITS,
  NOTIFICATION_EVENT_TYPES,
  defaultFollowUpPolicy,
  type FollowUpPolicy,
  type HostBudgets,
  type ModelDataPolicy,
  type NotificationEventType,
  type PeriodCaps,
  type RunArtifactLimits,
} from "@aidd-autopilot/core";
import { parseDockerSize, runResourceDemand, type HostResources } from "@aidd-autopilot/platform-docker";

export interface EgressAllowlist {
  deps: string[];
  agent: string[];
  publish: string[];
}

export interface GitHubAppConfig {
  appId: number;
  /**
   * Absolute path of the owner-only key file. Only the path is checked at load: the key is read when a
   * token is first needed and by the release gate, so stop, status, resume, prune, and container cleanup
   * keep working while the key file is bad.
   */
  privateKeyPath: string;
  /** Installation id per repository owner. */
  installations: Record<string, number>;
}

export interface NotificationsConfig {
  /**
   * Absolute path of the owner-only file that holds the webhook URL. The URL is a secret and never sits in this
   * config. Only the path is checked at load: the file is read when an event is sent, so a bad file never stops
   * the controller.
   */
  webhookUrlFile: string;
  /** Event types to send. Undefined sends every type. */
  events?: NotificationEventType[];
}

export interface ControllerConfig {
  repositories: string[];
  githubApp: GitHubAppConfig;
  runnerModelToken: string;
  runnerModelAuthMode: "oauth" | "api_key";
  runnerImage: string;
  repositoryWorkspaces: Record<string, string>;
  repositoryModelDataPolicies: Record<string, ModelDataPolicy>;
  dataDirectory: string;
  egress: "allowlist" | "open";
  egressAllowlist: EgressAllowlist;
  proxyImage: string;
  /** Canonical runtime path, pinned at load and executed as-is. */
  containerRuntime: string;
  /** basename of the declared runtime path. Passed as argv0 so multi-call binaries (OrbStack docker-tools) dispatch correctly. */
  containerRuntimeArgv0: string;
  containerCpus: number;
  containerMemory: string;
  containerPidsLimit: number;
  workspaceSize: string;
  tmpSize: string;
  outputSize: string;
  maxArtifactBytes: number;
  maxBundleBytes: number;
  maxArtifactFiles: number;
  ingestTimeoutSeconds: number;
  /** Runs that may hold a slot at once across every repository. A repository config may only narrow it. */
  maxConcurrentRuns: number;
  /** Daily and monthly USD caps (UTC periods), overall, per repository, and for automation runs. Absent: no period caps. */
  budgets?: HostBudgets;
  /** The most fires per hour one automation may declare. Absent: 4. */
  automationMaxFiresPerHour?: number;
  /** The most unfinished Issues one automation may declare. Absent: 2. */
  automationMaxConcurrent?: number;
  /** How late a scheduled automation slot may still fire, in minutes. Absent: 60. */
  catchUpWindowMinutes?: number;
  /** Absent when no notification is configured. */
  notifications?: NotificationsConfig;
  /** Host switch for knowledge proposals (Issue #30). A repository's `knowledge.enabled` is needed as well. */
  knowledgeProposals?: boolean;
  limits: {
    max_usd: number;
    max_wall_clock_seconds: number;
    max_attempts: number;
  };
  /**
   * The host follow-up policy for autopilot pull requests. loadConfig always sets it; a config built without it
   * gets defaultFollowUpPolicy(limits.max_usd).
   */
  followUp?: FollowUpPolicy;
}

const DIGEST_PINNED_IMAGE = /^(?:sha256:[0-9a-f]{64}|[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[A-Za-z0-9_.-]+)?@sha256:[0-9a-f]{64})$/;
const DOMAIN = /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const MAX_PRIVATE_KEY_BYTES = 16 * 1024;
const EGRESS_STAGES = ["deps", "agent", "publish"] as const;
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  "repositories",
  "repository_workspaces",
  "repository_model_data_policies",
  "github_app",
  "runner_model_token",
  "runner_model_auth_mode",
  "runner_image",
  "data_directory",
  "proxy_image",
  "container_runtime",
  "container_cpus",
  "container_memory",
  "container_pids_limit",
  "workspace_size",
  "tmp_size",
  "output_size",
  "max_artifact_bytes",
  "max_bundle_bytes",
  "max_artifact_files",
  "ingest_timeout_seconds",
  "egress",
  "allow_open_egress",
  "egress_allowlist",
  "max_usd_per_task",
  "max_wall_clock_seconds",
  "max_attempts",
  "max_concurrent_runs",
  "follow_up",
  "budgets",
  "notifications",
  "automation_max_fires_per_hour",
  "automation_max_concurrent",
  "catch_up_window_minutes",
  "knowledge_proposals",
]);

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
  for (const key of Object.keys(value)) {
    if (!KNOWN_KEYS.has(key)) throw new Error(`unknown configuration key: ${key}`);
  }

  const repositories = stringArray(value.repositories, "repositories");
  if (repositories.length === 0 || !repositories.every(isRepository)) throw new Error("At least one valid repository is required");
  const repositoryWorkspaces = workspaceMappings(value.repository_workspaces, repositories);
  const repositoryModelDataPolicies = modelDataPolicies(value.repository_model_data_policies, repositories);
  const githubApp = githubAppConfig(value.github_app, repositories);
  const runnerModelToken = credential(value.runner_model_token, "runner model credential");
  const runnerModelAuthMode = value.runner_model_auth_mode;
  if (runnerModelAuthMode !== "oauth" && runnerModelAuthMode !== "api_key") {
    throw new Error("runner_model_auth_mode must be oauth or api_key");
  }
  const runnerImage = string(value.runner_image, "runner_image");
  if (!DIGEST_PINNED_IMAGE.test(runnerImage)) throw new Error("runner_image must use an immutable sha256 digest");
  const dataDirectory = absolutePath(value.data_directory, "data_directory");
  const proxyImage = string(value.proxy_image, "proxy_image");
  if (!DIGEST_PINNED_IMAGE.test(proxyImage)) throw new Error("proxy_image must use an immutable sha256 digest");
  const containerRuntime = await executablePath(value.container_runtime, "container_runtime");
  const containerRuntimeArgv0 = basename(absolutePath(value.container_runtime, "container_runtime"));
  const egress = value.egress ?? "allowlist";
  if (egress !== "allowlist" && egress !== "open") throw new Error("egress must be allowlist or open");
  if (egress === "open" && value.allow_open_egress !== true) {
    throw new Error("egress=open requires allow_open_egress: true");
  }
  const egressAllowlist = egressAllowlistStages(value.egress_allowlist);
  const maxUsdPerTask = optionalNonNegativeNumber(value.max_usd_per_task, 10, "max_usd_per_task");
  const budgets = value.budgets === undefined ? undefined : hostBudgets(value.budgets, repositories);
  const notifications = notificationsConfig(value.notifications);

  return {
    repositories,
    githubApp,
    runnerModelToken,
    runnerModelAuthMode,
    runnerImage,
    repositoryWorkspaces,
    repositoryModelDataPolicies,
    dataDirectory,
    egress,
    egressAllowlist,
    proxyImage,
    containerRuntime,
    containerRuntimeArgv0,
    containerCpus: optionalPositiveNumber(value.container_cpus, 2, "container_cpus"),
    containerMemory: dockerSize(value.container_memory, "4g", "container_memory"),
    containerPidsLimit: optionalPositiveInteger(value.container_pids_limit, 512, "container_pids_limit"),
    workspaceSize: dockerSize(value.workspace_size, "2g", "workspace_size"),
    tmpSize: dockerSize(value.tmp_size, "512m", "tmp_size"),
    outputSize: dockerSize(value.output_size, "768m", "output_size"),
    maxArtifactBytes: optionalPositiveInteger(value.max_artifact_bytes, 64 * 1024 * 1024, "max_artifact_bytes"),
    maxBundleBytes: optionalPositiveInteger(value.max_bundle_bytes, 512 * 1024 * 1024, "max_bundle_bytes"),
    maxArtifactFiles: optionalPositiveInteger(value.max_artifact_files, 2000, "max_artifact_files"),
    ingestTimeoutSeconds: optionalPositiveInteger(value.ingest_timeout_seconds, 120, "ingest_timeout_seconds"),
    maxConcurrentRuns: optionalPositiveInteger(value.max_concurrent_runs, 1, "max_concurrent_runs"),
    knowledgeProposals: optionalBoolean(value.knowledge_proposals, "knowledge_proposals"),
    followUp: followUpPolicy(value.follow_up, maxUsdPerTask),
    ...(budgets === undefined ? {} : { budgets }),
    ...(notifications === undefined ? {} : { notifications }),
    automationMaxFiresPerHour: boundedInteger(value.automation_max_fires_per_hour, DEFAULT_HOST_AUTOMATION_LIMITS.max_fires_per_hour, 1, 12, "automation_max_fires_per_hour"),
    automationMaxConcurrent: boundedInteger(value.automation_max_concurrent, DEFAULT_HOST_AUTOMATION_LIMITS.max_concurrent, 1, 5, "automation_max_concurrent"),
    catchUpWindowMinutes: boundedInteger(value.catch_up_window_minutes, DEFAULT_CATCH_UP_WINDOW_MINUTES, 1, 24 * 60, "catch_up_window_minutes"),
    limits: {
      max_usd: maxUsdPerTask,
      max_wall_clock_seconds: optionalPositiveInteger(value.max_wall_clock_seconds, 7200, "max_wall_clock_seconds"),
      max_attempts: optionalPositiveInteger(value.max_attempts, 2, "max_attempts"),
    },
  };
}

export function assertAllowlistEgress(config: Pick<ControllerConfig, "egress">): void {
  if (config.egress !== "allowlist") throw new Error("Production dispatch requires egress allowlist mode");
}

export function assertImageDigests(config: Pick<ControllerConfig, "runnerImage" | "proxyImage">): void {
  if (!DIGEST_PINNED_IMAGE.test(config.runnerImage) || !DIGEST_PINNED_IMAGE.test(config.proxyImage)) {
    throw new Error("Production dispatch requires immutable runner and proxy image digests");
  }
}

/**
 * The output volume holds the bundle and the other artifacts at their caps. Checked at dispatch, not in the
 * runner's constructor, so an undersized explicit output_size still lets status and reconcile run.
 */
export function assertOutputSize(config: Pick<ControllerConfig, "outputSize" | "maxBundleBytes" | "maxArtifactBytes">): void {
  const output = parseDockerSize(config.outputSize);
  const requiredOutputBytes = config.maxBundleBytes + config.maxArtifactBytes;
  if (output === undefined || output.bytes < requiredOutputBytes) {
    throw new Error(`Production dispatch refused: output_size (${config.outputSize}) must hold max_bundle_bytes plus max_artifact_bytes (${requiredOutputBytes} bytes); raise output_size or lower max_bundle_bytes or max_artifact_bytes`);
  }
}

export function assertModelDataPolicy(config: Pick<ControllerConfig, "repositoryModelDataPolicies">, repository: string): void {
  if (config.repositoryModelDataPolicies[repository] === undefined) {
    throw new Error(`Production dispatch refused: no model_data_policy for ${repository}`);
  }
}

/**
 * Refuses dispatch when max_concurrent_runs runs, each at its container limits, would not fit in what Docker
 * has. Checked at dispatch, not at load, so status, reconcile, and stop keep working with an oversized setting.
 * The limits cap use and reserve nothing, so a single run is never refused: hosts that ran one run before keep doing so.
 */
export function assertHostCapacity(config: ControllerConfig, host: HostResources): void {
  if (config.maxConcurrentRuns <= 1) return;
  const perRun = runResourceDemand({ cpus: config.containerCpus, memory: config.containerMemory });
  const cpus = perRun.cpus * config.maxConcurrentRuns;
  const memoryBytes = perRun.memoryBytes * config.maxConcurrentRuns;
  if (cpus <= host.cpus && memoryBytes <= host.memoryBytes) return;
  throw new Error(`Dispatch refused: max_concurrent_runs (${config.maxConcurrentRuns}) runs at the per-run container limits need `
    + `${round(cpus)} CPUs and ${memoryBytes} bytes of memory, but Docker has ${host.cpus} CPUs and ${host.memoryBytes} bytes; `
    + "lower max_concurrent_runs, container_cpus, or container_memory, or give Docker more resources");
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}


/** Dispatch fails closed on a bad key; recovery and cleanup run before this check and do not need it. */
export async function assertGitHubAppKeyUsable(path: string): Promise<void> {
  try {
    await readGitHubAppPrivateKey(path);
  } catch (error: unknown) {
    throw new Error(`Production dispatch refused: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Checks at dispatch time, not only at config load, that the runtime binary is absolute, still exists, and is executable. */
export async function assertContainerRuntimeAvailable(path: string): Promise<void> {
  if (!isAbsolute(path)) throw new Error("Production dispatch requires an absolute container runtime");
  try {
    await access(path, constants.X_OK);
  } catch (error: unknown) {
    throw new Error(`Production dispatch refused: container_runtime is missing or not executable: ${path}`, { cause: error });
  }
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

function githubAppConfig(value: unknown, repositories: readonly string[]): GitHubAppConfig {
  if (!isRecord(value)) throw new Error("github_app is required: app_id, private_key_path, and installations");
  for (const key of Object.keys(value)) {
    if (!["app_id", "private_key_path", "installations"].includes(key)) throw new Error(`github_app has unknown key: ${key}`);
  }
  const appId = value.app_id;
  if (!Number.isInteger(appId) || (appId as number) < 1) throw new Error("github_app.app_id must be a positive integer");
  const privateKeyPath = absolutePath(value.private_key_path, "github_app.private_key_path");
  if (!isRecord(value.installations)) throw new Error("github_app.installations must map every repository owner to an installation id");
  const owners = [...new Set(repositories.map((repository) => repository.split("/")[0]!))].sort();
  const configured = Object.keys(value.installations).sort();
  if (configured.length !== owners.length || configured.some((owner, index) => owner !== owners[index])) {
    throw new Error("github_app.installations must name exactly the owners of the configured repositories");
  }
  const installations: Record<string, number> = {};
  for (const owner of owners) {
    const id = value.installations[owner];
    if (!Number.isInteger(id) || (id as number) < 1) throw new Error(`github_app.installations.${owner} must be a positive integer`);
    installations[owner] = id as number;
  }
  return { appId: appId as number, privateKeyPath, installations };
}

/**
 * Reads the App private key. The file must be a regular file, not a link, owned by the controller user
 * and closed to group and others, and hold an RSA key. A KeyObject never serializes its key material.
 */
export async function readGitHubAppPrivateKey(path: string): Promise<KeyObject> {
  let text: string;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile()) throw new Error("not a regular file");
      if ((metadata.mode & 0o077) !== 0) throw new KeyFileError("github_app.private_key_path must be owner-only (mode 0600 or 0400)");
      if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) {
        throw new KeyFileError("github_app.private_key_path must be owned by the controller user");
      }
      if (metadata.size > MAX_PRIVATE_KEY_BYTES) throw new Error("too large");
      text = await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch (error: unknown) {
    if (error instanceof KeyFileError) throw error;
    throw new Error("github_app.private_key_path must be a readable regular file, not a symbolic link", { cause: error });
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(text);
  } catch {
    throw new Error("github_app.private_key_path must hold an RSA private key in PEM form");
  }
  if (key.asymmetricKeyType !== "rsa") throw new Error("github_app.private_key_path must hold an RSA private key in PEM form");
  return key;
}

class KeyFileError extends Error {}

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

function modelDataPolicies(value: unknown, repositories: readonly string[]): Record<string, ModelDataPolicy> {
  if (!isRecord(value)) throw new Error("repository_model_data_policies must provide a model data policy for every repository");
  const configured = Object.keys(value).sort();
  const expected = [...repositories].sort();
  if (configured.length !== expected.length || configured.some((repository, index) => repository !== expected[index])) {
    throw new Error("repository_model_data_policies must provide exactly one model data policy for every repository");
  }
  return Object.fromEntries(repositories.map((repository) => [
    repository,
    modelDataPolicy(value[repository], `repository_model_data_policies.${repository}`),
  ]));
}

function modelDataPolicy(value: unknown, name: string): ModelDataPolicy {
  if (!isRecord(value)) throw new Error(`${name} must be an object`);
  for (const key of Object.keys(value)) {
    if (!["classification", "approved_by", "approved_on"].includes(key)) throw new Error(`${name} has unknown key: ${key}`);
  }
  const approvedOn = string(value.approved_on, `${name}.approved_on`);
  if (!isCalendarDate(approvedOn)) throw new Error(`${name}.approved_on must be a YYYY-MM-DD calendar date`);
  return {
    classification: string(value.classification, `${name}.classification`),
    approved_by: string(value.approved_by, `${name}.approved_by`),
    approved_on: approvedOn,
  };
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const FOLLOW_UP_KEYS = ["review", "ci", "max_runs_per_pull_request", "max_usd_per_pull_request", "max_consecutive_failures", "poll_interval_seconds"];

/** Follow-ups are on by default: three runs, one task budget, two failures in a row, polled every five minutes. */
function followUpPolicy(value: unknown, maxUsdPerTask: number): FollowUpPolicy {
  const defaults = defaultFollowUpPolicy(maxUsdPerTask);
  if (value === undefined) return defaults;
  if (!isRecord(value)) throw new Error("follow_up must be an object");
  for (const key of Object.keys(value)) {
    if (!FOLLOW_UP_KEYS.includes(key)) throw new Error(`follow_up has unknown key: ${key}`);
  }
  if (value.review !== undefined && typeof value.review !== "boolean") throw new Error("follow_up.review must be a boolean");
  if (value.ci !== undefined && typeof value.ci !== "boolean") throw new Error("follow_up.ci must be a boolean");
  return {
    review: value.review ?? defaults.review,
    ci: value.ci ?? defaults.ci,
    max_runs_per_pull_request: optionalPositiveInteger(value.max_runs_per_pull_request, defaults.max_runs_per_pull_request, "follow_up.max_runs_per_pull_request"),
    max_usd_per_pull_request: optionalNonNegativeNumber(value.max_usd_per_pull_request, defaults.max_usd_per_pull_request, "follow_up.max_usd_per_pull_request"),
    max_consecutive_failures: optionalPositiveInteger(value.max_consecutive_failures, defaults.max_consecutive_failures, "follow_up.max_consecutive_failures"),
    poll_interval_seconds: optionalPositiveInteger(value.poll_interval_seconds, defaults.poll_interval_seconds, "follow_up.poll_interval_seconds"),
  };
}

/**
 * `budgets: { daily_usd?, monthly_usd?, per_repository?: { "<owner/repo>": { daily_usd?, monthly_usd? } },
 * automation?: { daily_usd?, monthly_usd? } }`
 */
function hostBudgets(value: unknown, repositories: readonly string[]): HostBudgets {
  if (!isRecord(value)) throw new Error("budgets must be an object");
  for (const key of Object.keys(value)) {
    if (!["daily_usd", "monthly_usd", "per_repository", "automation"].includes(key)) throw new Error(`budgets has unknown key: ${key}`);
  }
  const automation = value.automation === undefined ? undefined : periodCaps(value.automation, "budgets.automation");
  const perRepository = value.per_repository ?? {};
  if (!isRecord(perRepository)) throw new Error("budgets.per_repository must be an object");
  const repositoryCaps: Record<string, PeriodCaps> = {};
  for (const [repository, caps] of Object.entries(perRepository)) {
    if (!repositories.includes(repository)) throw new Error(`budgets.per_repository names an unconfigured repository: ${repository}`);
    repositoryCaps[repository] = periodCaps(caps, `budgets.per_repository.${repository}`);
  }
  return {
    ...periodCaps({ daily_usd: value.daily_usd, monthly_usd: value.monthly_usd }, "budgets"),
    per_repository: repositoryCaps,
    ...(automation === undefined ? {} : { automation }),
  };
}

function periodCaps(value: unknown, name: string): PeriodCaps {
  if (!isRecord(value)) throw new Error(`${name} must be an object`);
  const caps: PeriodCaps = {};
  for (const [key, cap] of Object.entries(value)) {
    if (key !== "daily_usd" && key !== "monthly_usd") throw new Error(`${name} has unknown key: ${key}`);
    if (cap === undefined) continue;
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0) throw new Error(`${name}.${key} must be a non-negative number`);
    caps[key] = cap;
  }
  return caps;
}

function egressAllowlistStages(value: unknown): EgressAllowlist {
  if (value === undefined) return { deps: [], agent: [], publish: [] };
  if (!isRecord(value)) throw new Error("egress_allowlist must be an object with optional deps, agent, and publish domain arrays");
  for (const key of Object.keys(value)) {
    if (!(EGRESS_STAGES as readonly string[]).includes(key)) throw new Error(`egress_allowlist has unknown stage: ${key}`);
  }
  const stages = {} as EgressAllowlist;
  for (const stage of EGRESS_STAGES) {
    const domains = value[stage] ?? [];
    if (!Array.isArray(domains) || !domains.every((domain) => typeof domain === "string" && DOMAIN.test(domain))) {
      throw new Error(`egress_allowlist.${stage} contains an invalid domain`);
    }
    stages[stage] = [...new Set(domains as string[])];
  }
  return stages;
}

function optionalBoolean(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function notificationsConfig(value: unknown): NotificationsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("notifications must be an object with webhook_url_file and optional events");
  for (const key of Object.keys(value)) {
    if (!["webhook_url_file", "events"].includes(key)) throw new Error(`notifications has unknown key: ${key}`);
  }
  const webhookUrlFile = absolutePath(value.webhook_url_file, "notifications.webhook_url_file");
  if (value.events === undefined) return { webhookUrlFile };
  const events = value.events;
  if (!Array.isArray(events) || events.length === 0
    || !events.every((event) => (NOTIFICATION_EVENT_TYPES as readonly unknown[]).includes(event))) {
    throw new Error(`notifications.events must be a non-empty array of: ${NOTIFICATION_EVENT_TYPES.join(", ")}`);
  }
  return { webhookUrlFile, events: [...new Set(events as NotificationEventType[])] };
}

function absolutePath(value: unknown, name: string): string {
  const path = string(value, name);
  if (!isAbsolute(path)) throw new Error(`${name} must be absolute`);
  return path;
}

function dockerSize(value: unknown, fallback: string, name: string): string {
  const size = parseDockerSize(value === undefined ? fallback : string(value, name));
  if (size === undefined) throw new Error(`${name} must be a positive Docker size such as 512m or 2g`);
  return size.text;
}

function optionalNonNegativeNumber(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  return value;
}

function optionalPositiveNumber(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

export const DEFAULT_CATCH_UP_WINDOW_MINUTES = 60;

function boundedInteger(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value as number;
}

function optionalPositiveInteger(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`${name} must be a positive integer`);
  return value as number;
}

/**
 * Host-side limits for reading a run's artifact directory. They match the staged runner's ingest limits:
 * the bundle is the largest file and is bounded by its own cap. Ingest and `report` both use this, so a
 * directory the controller accepted is never rejected by the report for being too large.
 */
export function controllerArtifactLimits(config: Pick<ControllerConfig, "maxArtifactBytes" | "maxBundleBytes" | "maxArtifactFiles">): RunArtifactLimits {
  return {
    ...DEFAULT_RUN_ARTIFACT_LIMITS,
    maxArtifactBytes: config.maxBundleBytes,
    maxArtifactCount: config.maxArtifactFiles,
    maxTotalBytes: config.maxArtifactBytes + config.maxBundleBytes,
  };
}
