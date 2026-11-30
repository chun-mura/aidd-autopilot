import { knowledgePathPatternProblem, validateRepositoryConfig, type RepositoryConfig, type RunRequest } from "@aidd-autopilot/contracts";
import { defaultFollowUpPolicy, type FollowUpPolicy } from "./follow-up.js";
import { templateErrors, type ResolvedAutomation } from "./automation.js";
import type { HostBudgets, PeriodCaps } from "./budget.js";
import { parseCron } from "./cron.js";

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

/** The repository's resolved knowledge settings (Issue #30), before dispatch decides whether this run may propose. */
export type RepositoryKnowledge = NonNullable<RunRequest["knowledge"]> & { max_open_pull_requests: number };
/** The resolved harness verification pinned into the run request. Present only when the repository declares `verify`. */
export type RepositoryVerify = NonNullable<RunRequest["verify"]>;

/** The resolved review risk policy pinned into the run request. Present only when the repository declares `review_risk`. */
export type RepositoryReviewRisk = NonNullable<RunRequest["review_risk"]>;

export type ResolvedRepositoryConfig = {
  ok: true;
  base_branch: string;
  limits: RunRequest["limits"];
  /** The repository's own bound on runs holding a slot. Absent when it declares none: only the host bound applies. */
  max_concurrent_runs?: number;
  blob_sha: string | null;
  setup?: RepositorySetup;
  /** Present only when the repository declares `knowledge`. */
  knowledge?: RepositoryKnowledge;
  /** The follow-up policy narrowed by the repository. Absent when it declares none: the host policy applies. */
  follow_up?: FollowUpPolicy;
  verify?: RepositoryVerify;
  reviewRisk?: RepositoryReviewRisk;
  /** This repository's period caps: its declared ones, else the host's for it. Absent when neither sets one. */
  budgets?: PeriodCaps;
  /** Declared automations, within the host's automation limits. Absent when none is declared. */
  automations?: ResolvedAutomation[];
};

/** The host's bounds on what one automation may declare. */
export interface HostAutomationLimits {
  max_fires_per_hour: number;
  max_concurrent: number;
}

export const DEFAULT_HOST_AUTOMATION_LIMITS: HostAutomationLimits = { max_fires_per_hour: 4, max_concurrent: 2 };
const DEFAULT_PREFLIGHT_TIMEOUT_SECONDS = 120;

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

/** Knowledge defaults (Issue #30). The knowledge phase may spend at most this share of the host task budget. */
export const KNOWLEDGE_DEFAULTS = { paths: ["CLAUDE.md", "AGENTS.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5, max_open_pull_requests: 1 } as const;
export const KNOWLEDGE_MAX_USD_SHARE = 0.2;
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
export function resolveRepositoryConfig(input: ResolveInput): RepositoryConfigResolution {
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

interface ResolveInput {
  hostLimits: RunRequest["limits"];
  hostMaxConcurrentRuns: number;
  /** The host follow-up policy. Defaults to defaultFollowUpPolicy(hostLimits.max_usd). */
  hostFollowUp?: FollowUpPolicy;
  /** The host's period caps. Absent: the host sets none. */
  hostBudgets?: HostBudgets;
  /** Which repository the snapshot is of. Needed to find the host's caps for it. */
  repository?: string;
  /** Absent: DEFAULT_HOST_AUTOMATION_LIMITS. */
  hostAutomationLimits?: HostAutomationLimits;
  snapshot: RepositoryConfigSnapshot;
}

function resolveUnbounded(input: ResolveInput): RepositoryConfigResolution {
  const { hostLimits, hostMaxConcurrentRuns, snapshot } = input;
  const hostRepositoryCaps = input.repository === undefined ? {} : input.hostBudgets?.per_repository[input.repository] ?? {};
  const file = snapshot.file;
  if (file.kind === "absent") {
    return withBudgets({ ok: true, base_branch: snapshot.default_branch, limits: { ...hostLimits }, blob_sha: null }, hostRepositoryCaps);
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
  const knowledge = resolveKnowledge(declared.knowledge, hostLimits.max_usd, errors);
  const verify = resolveVerify(declared.verify, errors);
  const followUp = resolveFollowUp(declared.follow_up, input.hostFollowUp ?? defaultFollowUpPolicy(hostLimits.max_usd), errors);
  // Default shadow: the classification is shown in the pull request body, and no label is applied.
  const reviewRisk: RepositoryReviewRisk | undefined = declared.review_risk === undefined
    ? undefined
    : { mode: declared.review_risk.mode ?? "shadow", high_risk_paths: [...(declared.review_risk.high_risk_paths ?? [])] };
  const budgets = resolveBudgets(declared.budgets, input.hostBudgets ?? { per_repository: {} }, hostRepositoryCaps, errors);
  const automations = resolveAutomations(declared.automations, limits.max_usd, input.hostAutomationLimits ?? DEFAULT_HOST_AUTOMATION_LIMITS, errors);
  if (errors.length > 0) return { ok: false, errors, blob_sha: file.blob_sha };
  return withBudgets({
    ok: true,
    base_branch: declared.base_branch ?? snapshot.default_branch,
    limits,
    ...(maxConcurrentRuns === undefined ? {} : { max_concurrent_runs: maxConcurrentRuns }),
    blob_sha: file.blob_sha,
    ...(knowledge === undefined ? {} : { knowledge }),
    ...(setup === undefined ? {} : { setup }),
    ...(verify === undefined ? {} : { verify }),
    ...(automations === undefined ? {} : { automations }),
    ...(followUp === undefined ? {} : { follow_up: followUp }),
    ...(reviewRisk === undefined ? {} : { reviewRisk }),
  }, budgets);
}

/**
 * Each automation's limits may only narrow the host's: a larger value is an error, never clamped. Its run
 * budget is checked against the effective task budget, so it can never exceed the host's or the repository's.
 */
function resolveAutomations(
  declared: RepositoryConfig["automations"],
  taskMaxUsd: number,
  host: HostAutomationLimits,
  errors: string[],
): ResolvedAutomation[] | undefined {
  if (declared === undefined || declared.length === 0) return undefined;
  const seen = new Set<string>();
  return declared.map((entry, index) => {
    const path = `/automations/${index}`;
    if (seen.has(entry.id)) errors.push(`${path}/id ${JSON.stringify(entry.id)} is declared twice`);
    seen.add(entry.id);
    let trigger: ResolvedAutomation["trigger"];
    if (entry.trigger.schedule !== undefined) {
      trigger = { kind: "schedule", cron: entry.trigger.schedule.cron };
      try {
        parseCron(trigger.cron);
      } catch (error: unknown) {
        errors.push(`${path}/trigger/schedule/${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      trigger = { kind: "ci_failure", workflows: [...(entry.trigger.ci_failure?.workflows ?? [])] };
    }
    errors.push(...templateErrors(entry.issue.title_template, trigger.kind, `${path}/issue/title_template`));
    errors.push(...templateErrors(entry.issue.body_template, trigger.kind, `${path}/issue/body_template`));
    const firesPerHour = entry.limits?.max_fires_per_hour ?? 1;
    if (firesPerHour > host.max_fires_per_hour) {
      errors.push(`${path}/limits/max_fires_per_hour ${firesPerHour} exceeds the host limit ${host.max_fires_per_hour}`);
    }
    const concurrent = entry.limits?.max_concurrent ?? 1;
    if (concurrent > host.max_concurrent) {
      errors.push(`${path}/limits/max_concurrent ${concurrent} exceeds the host limit ${host.max_concurrent}`);
    }
    const maxUsd = entry.limits?.max_usd;
    if (maxUsd !== undefined && maxUsd > taskMaxUsd) errors.push(`${path}/limits/max_usd ${maxUsd} exceeds max_usd ${taskMaxUsd}`);
    const timeout = entry.preflight?.timeout_seconds ?? DEFAULT_PREFLIGHT_TIMEOUT_SECONDS;
    return {
      id: entry.id,
      trigger,
      ...(entry.preflight === undefined ? {} : { preflight: { commands: [...entry.preflight.commands], timeout_seconds: timeout } }),
      issue: { title_template: entry.issue.title_template, body_template: entry.issue.body_template },
      limits: { max_fires_per_hour: firesPerHour, max_concurrent: concurrent, ...(maxUsd === undefined ? {} : { max_usd: maxUsd }) },
    };
  });
}

const PERIOD_KEYS = ["daily_usd", "monthly_usd"] as const;

/**
 * A declared cap may only narrow the host's: it is checked against the smaller of the host's repository and
 * global caps for that period, and a larger value is an error, never clamped. An undeclared period keeps the
 * host's repository cap. The global caps still apply at dispatch on their own.
 */
function resolveBudgets(declared: RepositoryConfig["budgets"], host: HostBudgets, hostRepository: PeriodCaps, errors: string[]): PeriodCaps {
  const caps: PeriodCaps = {};
  for (const key of PERIOD_KEYS) {
    const value = declared?.[key];
    const bounds = [host[key], hostRepository[key]].filter((bound): bound is number => bound !== undefined);
    if (value !== undefined && bounds.length > 0 && value > Math.min(...bounds)) {
      errors.push(`/budgets/${key} ${value} exceeds the host cap ${Math.min(...bounds)}`);
    }
    const cap = value ?? hostRepository[key];
    if (cap !== undefined) caps[key] = cap;
  }
  return caps;
}

function withBudgets(resolution: ResolvedRepositoryConfig, budgets: PeriodCaps): ResolvedRepositoryConfig {
  return Object.keys(budgets).length === 0 ? resolution : { ...resolution, budgets: { ...budgets } };
}

const FOLLOW_UP_LIMIT_KEYS = ["max_runs_per_pull_request", "max_usd_per_pull_request", "max_consecutive_failures"] as const;

function resolveFollowUp(declared: RepositoryConfig["follow_up"], host: FollowUpPolicy, errors: string[]): FollowUpPolicy | undefined {
  if (declared === undefined) return undefined;
  const policy: FollowUpPolicy = { ...host, review: host.review && (declared.review ?? true), ci: host.ci && (declared.ci ?? true) };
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

/**
 * Knowledge files are documents the next run reads, never configuration it executes, so every path pattern is
 * checked here. The phase budget is bounded by a share of the host task budget, which the repository cannot raise.
 */
function resolveKnowledge(declared: RepositoryConfig["knowledge"], hostMaxUsd: number, errors: string[]): RepositoryKnowledge | undefined {
  if (declared === undefined) return undefined;
  const paths = declared.paths ?? [...KNOWLEDGE_DEFAULTS.paths];
  paths.forEach((pattern, index) => {
    const problem = knowledgePathPatternProblem(pattern);
    if (problem !== undefined) errors.push(`/knowledge/paths/${index} ${JSON.stringify(pattern)} ${problem}`);
  });
  const ceiling = hostMaxUsd * KNOWLEDGE_MAX_USD_SHARE;
  const maxUsd = declared.max_usd ?? Math.min(KNOWLEDGE_DEFAULTS.max_usd, ceiling);
  if (maxUsd > ceiling) errors.push(`/knowledge/max_usd ${maxUsd} exceeds ${KNOWLEDGE_MAX_USD_SHARE * 100}% of the host max_usd ${hostMaxUsd}`);
  return {
    enabled: declared.enabled ?? false,
    paths,
    max_added_lines: declared.max_added_lines ?? KNOWLEDGE_DEFAULTS.max_added_lines,
    max_bytes: declared.max_bytes ?? KNOWLEDGE_DEFAULTS.max_bytes,
    max_usd: maxUsd,
    max_open_pull_requests: declared.max_open_pull_requests ?? KNOWLEDGE_DEFAULTS.max_open_pull_requests,
  };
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
    private readonly hostBudgets?: HostBudgets,
    private readonly hostAutomationLimits?: HostAutomationLimits,
  ) {}

  async load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>> {
    const entries: Array<[string, RepositoryConfigResolution]> = [];
    for (const repository of this.repositories) {
      const snapshot = await this.source.read(repository);
      entries.push([repository, resolveRepositoryConfig({
        hostLimits: this.hostLimits,
        hostMaxConcurrentRuns: this.hostMaxConcurrentRuns,
        ...(this.hostFollowUp === undefined ? {} : { hostFollowUp: this.hostFollowUp }),
        ...(this.hostBudgets === undefined ? {} : { hostBudgets: this.hostBudgets }),
        ...(this.hostAutomationLimits === undefined ? {} : { hostAutomationLimits: this.hostAutomationLimits }),
        repository,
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
