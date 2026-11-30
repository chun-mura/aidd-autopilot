import { validateRepositoryConfig, type RepositoryConfig, type RunRequest } from "@aidd-autopilot/contracts";
import { defaultFollowUpPolicy, type FollowUpPolicy } from "./follow-up.js";

export const REPOSITORY_CONFIG_PATH = ".aidd/autopilot.json";

export type RepositoryConfigFile =
  | { kind: "absent" }
  | { kind: "present"; blob_sha: string; text: string }
  /** The path exists but cannot be a config: wrong type, too large, or not UTF-8. */
  | { kind: "invalid"; blob_sha: string | null; reason: string };

/** What a repository's default branch says, read without a ref so a pull request cannot change it. */
export interface RepositoryConfigSnapshot {
  default_branch: string;
  file: RepositoryConfigFile;
}

export interface RepositoryConfigSource {
  read(repository: string): Promise<RepositoryConfigSnapshot>;
}

/** The resolved deps-stage setup pinned into the run request. Present only when the repository declares `setup`. */
export type RepositorySetup = NonNullable<RunRequest["setup"]>;

/** The resolved harness verification pinned into the run request. Present only when the repository declares `verify`. */
export type RepositoryVerify = NonNullable<RunRequest["verify"]>;

export type ResolvedRepositoryConfig = {
  ok: true;
  base_branch: string;
  limits: RunRequest["limits"];
  /** The repository's own bound on runs holding a slot. Absent when it declares none: only the host bound applies. */
  max_concurrent_runs?: number;
  blob_sha: string | null;
  setup?: RepositorySetup;
  /** The follow-up policy narrowed by the repository. Absent when it declares none: the host policy applies. */
  follow_up?: FollowUpPolicy;
  verify?: RepositoryVerify;
};

export type RepositoryConfigResolution =
  | ResolvedRepositoryConfig
  | { ok: false; errors: string[]; blob_sha: string | null };

export interface RepositoryConfigLoader {
  load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>>;
}

const LIMIT_KEYS = ["max_usd", "max_wall_clock_seconds", "max_attempts"] as const;
const SIZES = ["S", "M", "L"] as const;

/** The deps stage's host timeout. A repository's setup may shorten it, never lengthen it. */
export const HOST_SETUP_TIMEOUT_SECONDS = 900;

/** The host's per-command timeout for harness verification. A repository may shorten it, never lengthen it. */
export const HOST_VERIFY_TIMEOUT_SECONDS = 900;

/** The subset of `git check-ref-format --branch` rules that can be checked without git. */
export function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 255 || name === "@") return false;
  if (name.startsWith("-") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;
  // Control characters, space, and the characters git forbids in ref names.
  if (/[\u0000- \u007f~^:?*[\\]/.test(name)) return false;
  return name.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Applies a repository's declared settings on top of the host's. A repository may only narrow the host
 * limits: a larger value is an error, never clamped, so the declared and effective budgets cannot differ.
 */
export function resolveRepositoryConfig(input: {
  hostLimits: RunRequest["limits"];
  hostMaxConcurrentRuns: number;
  /** The host follow-up policy. Defaults to defaultFollowUpPolicy(hostLimits.max_usd). */
  hostFollowUp?: FollowUpPolicy;
  snapshot: RepositoryConfigSnapshot;
}): RepositoryConfigResolution {
  const resolution = resolveUnbounded(input);
  return resolution.ok ? resolution : { ...resolution, errors: boundErrors(resolution.errors) };
}

/** Ajv reports one error per unknown key, so the count is bounded as well as each message. */
const MAX_ERROR_COUNT = 10;

function boundErrors(errors: string[]): string[] {
  const kept = errors.slice(0, MAX_ERROR_COUNT).map(truncateError);
  return errors.length > MAX_ERROR_COUNT ? [...kept, `… and ${errors.length - MAX_ERROR_COUNT} more errors`] : kept;
}

/** Errors quote repository-supplied text, and they end up in an Issue comment with a size limit. */
const MAX_ERROR_CHARACTERS = 200;

function truncateError(error: string): string {
  return error.length <= MAX_ERROR_CHARACTERS ? error : `${error.slice(0, MAX_ERROR_CHARACTERS - 1)}…`;
}

function resolveUnbounded(input: {
  hostLimits: RunRequest["limits"];
  hostMaxConcurrentRuns: number;
  hostFollowUp?: FollowUpPolicy;
  snapshot: RepositoryConfigSnapshot;
}): RepositoryConfigResolution {
  const { hostLimits, hostMaxConcurrentRuns, snapshot } = input;
  const file = snapshot.file;
  if (file.kind === "absent") {
    return { ok: true, base_branch: snapshot.default_branch, limits: { ...hostLimits }, blob_sha: null };
  }
  if (file.kind === "invalid") return { ok: false, errors: [file.reason], blob_sha: file.blob_sha };

  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text) as unknown;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, errors: [`${REPOSITORY_CONFIG_PATH} is not valid JSON: ${detail}`], blob_sha: file.blob_sha };
  }
  const validated = validateRepositoryConfig(parsed);
  if (!validated.ok) return { ok: false, errors: validated.errors, blob_sha: file.blob_sha };

  const declared = validated.value;
  const errors: string[] = [];
  if (declared.base_branch !== undefined && !isValidBranchName(declared.base_branch)) {
    errors.push(`/base_branch is not a valid branch name: ${JSON.stringify(declared.base_branch)}`);
  }
  const limits = { ...hostLimits };
  for (const key of LIMIT_KEYS) {
    const value = declared.limits?.[key];
    if (value === undefined) continue;
    if (value > hostLimits[key]) errors.push(`/limits/${key} ${value} exceeds the host limit ${hostLimits[key]}`);
    else limits[key] = value;
  }
  // Checked against the effective max_usd, so a size budget can never be larger than the task budget.
  const bySize = declared.limits?.max_usd_by_size;
  if (bySize !== undefined) {
    for (const size of SIZES) {
      const value = bySize[size];
      if (value !== undefined && value > limits.max_usd) {
        errors.push(`/limits/max_usd_by_size/${size} ${value} exceeds max_usd ${limits.max_usd}`);
      }
    }
    limits.max_usd_by_size = { ...bySize };
  }
  const maxConcurrentRuns = declared.limits?.max_concurrent_runs;
  if (maxConcurrentRuns !== undefined && maxConcurrentRuns > hostMaxConcurrentRuns) {
    errors.push(`/limits/max_concurrent_runs ${maxConcurrentRuns} exceeds the host limit ${hostMaxConcurrentRuns}`);
  }
  const setup = resolveSetup(declared.setup, errors);
  const verify = resolveVerify(declared.verify, errors);
  const followUp = resolveFollowUp(declared.follow_up, input.hostFollowUp ?? defaultFollowUpPolicy(hostLimits.max_usd), errors);
  if (errors.length > 0) return { ok: false, errors, blob_sha: file.blob_sha };
  return {
    ok: true,
    base_branch: declared.base_branch ?? snapshot.default_branch,
    limits,
    ...(maxConcurrentRuns === undefined ? {} : { max_concurrent_runs: maxConcurrentRuns }),
    blob_sha: file.blob_sha,
    ...(setup === undefined ? {} : { setup }),
    ...(verify === undefined ? {} : { verify }),
    ...(followUp === undefined ? {} : { follow_up: followUp }),
  };
}

const FOLLOW_UP_LIMIT_KEYS = ["max_runs_per_pull_request", "max_usd_per_pull_request", "max_consecutive_failures"] as const;

function resolveFollowUp(declared: RepositoryConfig["follow_up"], host: FollowUpPolicy, errors: string[]): FollowUpPolicy | undefined {
  if (declared === undefined) return undefined;
  const policy: FollowUpPolicy = { ...host, review: host.review && (declared.review ?? true) };
  for (const key of FOLLOW_UP_LIMIT_KEYS) {
    const value = declared[key];
    if (value === undefined) continue;
    if (value > host[key]) errors.push(`/follow_up/${key} ${value} exceeds the host limit ${host[key]}`);
    else policy[key] = value;
  }
  return policy;
}

function resolveVerify(declared: RepositoryConfig["verify"], errors: string[]): RepositoryVerify | undefined {
  if (declared === undefined) return undefined;
  const timeout = declared.timeout_seconds ?? HOST_VERIFY_TIMEOUT_SECONDS;
  if (timeout > HOST_VERIFY_TIMEOUT_SECONDS) {
    errors.push(`/verify/timeout_seconds ${timeout} exceeds the host limit ${HOST_VERIFY_TIMEOUT_SECONDS}`);
  }
  return { commands: [...declared.commands], timeout_seconds: timeout };
}

function resolveSetup(declared: RepositoryConfig["setup"], errors: string[]): RepositorySetup | undefined {
  if (declared === undefined) return undefined;
  const timeout = declared.timeout_seconds ?? HOST_SETUP_TIMEOUT_SECONDS;
  if (timeout > HOST_SETUP_TIMEOUT_SECONDS) {
    errors.push(`/setup/timeout_seconds ${timeout} exceeds the host limit ${HOST_SETUP_TIMEOUT_SECONDS}`);
  }
  return {
    commands: declared.commands ?? [],
    allow_install_scripts: declared.allow_install_scripts ?? false,
    timeout_seconds: timeout,
  };
}

/**
 * Reads every repository's config once per tick. The dispatch gate checks rulesets against the loaded
 * base branches, and the controller dispatches with the same values, so the two never disagree.
 */
export class RepositoryConfigTable implements RepositoryConfigLoader {
  private loaded: ReadonlyMap<string, RepositoryConfigResolution> | undefined;

  constructor(
    private readonly source: RepositoryConfigSource,
    private readonly repositories: readonly string[],
    private readonly hostLimits: RunRequest["limits"],
    private readonly hostMaxConcurrentRuns: number,
    private readonly hostFollowUp?: FollowUpPolicy,
  ) {}

  async load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>> {
    const entries: Array<[string, RepositoryConfigResolution]> = [];
    for (const repository of this.repositories) {
      const snapshot = await this.source.read(repository);
      entries.push([repository, resolveRepositoryConfig({
        hostLimits: this.hostLimits,
        hostMaxConcurrentRuns: this.hostMaxConcurrentRuns,
        ...(this.hostFollowUp === undefined ? {} : { hostFollowUp: this.hostFollowUp }),
        snapshot,
      })]);
    }
    this.loaded = new Map(entries);
    return this.loaded;
  }

  get(repository: string): RepositoryConfigResolution {
    const resolution = this.loaded?.get(repository);
    if (resolution === undefined) throw new Error(`Repository configuration was not loaded for ${repository}`);
    return resolution;
  }
}
