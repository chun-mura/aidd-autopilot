import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALWAYS_HIGH_RISK_PATHS, isKnowledgeFile, KNOWLEDGE_BUNDLE_FILE, matchesAnyPattern, matchesPattern, validateRunEvent, validateRunResult, type RunResult } from "@aidd-autopilot/contracts";
import { GitCommandError, isAllowedBranch, isObjectId, runGit } from "./git.js";

/**
 * Host-free verification of one run's output directory (the "ingest" stage).
 * It runs with no network. It never executes or unpacks anything from the
 * workflow except as git objects in a fresh bare repository, and it copies only
 * verified files to the output directory.
 */

export const INGEST_REPORT_FILE = "ingest-report.json";
export const RESULT_FILE = "result.json";
export const EVENTS_FILE = "events.ndjson";
export const BUNDLE_FILE = "branch.bundle";

export interface IngestLimits {
  /**
   * Sum of raw bytes of every file except the bundle, and separately the uncompressed size of the
   * objects in `base..tip` (the history the branch adds). History below base is not counted.
   */
  maxTotalBytes: number;
  maxFiles: number;
  /** Per-file limit for every file except the bundle. */
  maxFileBytes: number;
  /** Size limit for the bundle file. It carries the full history, so it is sized separately. */
  maxBundleBytes: number;
  maxJsonDepth: number;
  maxJsonBytes: number;
  wallClockMs: number;
  /**
   * Glob-like patterns (matchesAnyPattern in contracts): `dir/**` (prefix) or an exact path, anchored at the repository
   * root. A pattern whose first path component is `**` also matches the rest of the pattern below any directory.
   * Matched case-insensitively.
   */
  autoExecPaths: readonly string[];
}

export const DEFAULT_AUTO_EXEC_PATHS: readonly string[] = [
  ".github/workflows/**",
  ".github/actions/**",
  ".gitmodules",
  // direnv loads the .envrc of whichever directory a shell enters, so a nested one runs too.
  "**/.envrc",
  ".vscode/**",
  ".devcontainer/**",
  // The single-file form of the dev container definition; its lifecycle commands run when the container is built.
  ".devcontainer.json",
  ".husky/**",
  // Local git hook managers: a hook installed on a developer's machine runs whatever these define on the next commit.
  ".githooks/**",
  ".pre-commit-config.yaml",
  "lefthook.yml",
  ".lefthook.yml",
  // Claude Code project configuration: hooks, commands, agents, skills and MCP servers are loaded and run by the
  // next session in the repository, on a developer's machine or in the next run's agent stage. A session started
  // in a subdirectory (a monorepo package) loads that directory's, so they are refused at any depth. Instruction
  // documents such as CLAUDE.md are only read and stay allowed.
  "**/.claude/**",
  "**/.mcp.json",
  // The repository's own settings: only its owners change them, never an agent-authored pull request.
  ".aidd/autopilot.json",
];

/**
 * A split proposal's branch becomes a pull request that a human reads as a design document, so it may add
 * that one document under docs/design/ and nothing else. Same pattern as the workflow's own check.
 */
const SPLIT_DESIGN_DOCUMENT = /^docs\/design\/[a-z0-9][a-z0-9._-]{0,99}\.md$/;

export const DEFAULT_INGEST_LIMITS: IngestLimits = {
  maxTotalBytes: 64 * 1024 * 1024,
  maxFiles: 64,
  maxFileBytes: 32 * 1024 * 1024,
  maxBundleBytes: 512 * 1024 * 1024,
  maxJsonDepth: 32,
  maxJsonBytes: 1024 * 1024,
  wallClockMs: 120_000,
  autoExecPaths: DEFAULT_AUTO_EXEC_PATHS,
};

export interface IngestOptions {
  /** Read-only directory produced by the agent stage. */
  inputDirectory: string;
  /** Created if missing. Receives only verified files and the report. */
  outputDirectory: string;
  base: string;
  branch: string;
  limits?: Partial<IngestLimits>;
  /** Parent for the scratch repository. Production points this at tmpfs. */
  scratchDirectory?: string;
  /**
   * The run's pinned `review_risk.high_risk_paths`. Ingest reports which of these (and ALWAYS_HIGH_RISK_PATHS) a path
   * touched by any commit matches, so the review risk level does not depend on the agent stage's own report.
   */
  highRiskPaths?: readonly string[];
  /**
   * Knowledge settings pinned in the request (Issue #30). `paths` marks which work-branch paths are knowledge files.
   * `proposal` is set only when the run may propose: it names the knowledge branch and its limits.
   */
  knowledge?: { paths: readonly string[]; proposal?: { branch: string; maxAddedLines: number; maxBytes: number } };
}

/** The knowledge part of the report. A rejected proposal never changes the run's own verdict. */
export interface KnowledgeReport {
  /** Work-branch paths that are knowledge files, so the work pull request can say it changes them. */
  touched_paths: string[];
  proposal?: {
    verdict: "accept" | "reject";
    reasons: string[];
    tip: string | null;
    files: Array<{ path: string; added_lines: number }>;
  };
}

export interface IngestReport {
  schema_version: 1;
  verdict: "accept" | "reject";
  reasons: string[];
  base: string;
  branch: string;
  status: RunResult["status"] | null;
  tip: string | null;
  counts: { files: number; total_bytes: number; commits: number };
  /** High-risk path rules matched by a path any commit touched, in rule order. Empty without a bundle. */
  risk_path_matches: string[];
  limits: IngestLimits;
  knowledge?: KnowledgeReport;
}

/** Caller error (bad options). No report is written. */
export class IngestUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestUsageError";
  }
}

class Rejection {
  constructor(readonly reason: string) {}
}

class BudgetExceeded {}

class Budget {
  readonly #deadline: number;

  constructor(wallClockMs: number) {
    this.#deadline = Date.now() + wallClockMs;
  }

  remainingMs(): number {
    const remaining = this.#deadline - Date.now();
    if (remaining <= 0) throw new BudgetExceeded();
    return remaining;
  }

  expired(): boolean {
    return Date.now() >= this.#deadline;
  }
}

export async function ingestRun(options: IngestOptions): Promise<IngestReport> {
  if (!isObjectId(options.base)) throw new IngestUsageError("base must be a full commit id");
  if (!isAllowedBranch(options.branch)) throw new IngestUsageError("branch must be an aidd/ branch");
  const limits: IngestLimits = { ...DEFAULT_INGEST_LIMITS, ...options.limits };
  validateLimits(limits);

  const reasons: string[] = [];
  let status: RunResult["status"] | null = null;
  let tip: string | null = null;
  let counts = { files: 0, total_bytes: 0, commits: 0 };
  let riskPathMatches: string[] = [];
  let contents = new Map<string, Buffer>();
  let knowledge: KnowledgeReport | undefined;
  const budget = new Budget(limits.wallClockMs);
  const scratch = await mkdtemp(join(options.scratchDirectory ?? tmpdir(), "aidd-ingest-"));
  try {
    try {
      const verified = await verify(options, limits, budget, scratch, reasons);
      status = verified.status;
      tip = verified.tip;
      counts = { ...verified.counts, commits: verified.commits };
      riskPathMatches = verified.riskPathMatches;
      contents = verified.contents;
      knowledge = verified.knowledge;
      if (budget.expired()) reasons.push("timeout");
    } catch (error: unknown) {
      if (error instanceof Rejection) reasons.push(error.reason);
      else if (error instanceof BudgetExceeded) reasons.push("timeout");
      else throw error;
    }

    const report: IngestReport = {
      schema_version: 1,
      verdict: reasons.length === 0 ? "accept" : "reject",
      reasons: unique(reasons),
      base: options.base,
      branch: options.branch,
      status,
      tip,
      counts,
      risk_path_matches: riskPathMatches,
      limits,
      ...(knowledge === undefined ? {} : { knowledge }),
    };
    await mkdir(options.outputDirectory, { recursive: true, mode: 0o700 });
    if (report.verdict === "accept") {
      for (const [name, bytes] of contents) await writeExclusive(join(options.outputDirectory, name), bytes);
    }
    await writeExclusive(join(options.outputDirectory, INGEST_REPORT_FILE), Buffer.from(`${JSON.stringify(report, null, 2)}\n`));
    return report;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

interface Verified {
  status: RunResult["status"];
  tip: string | null;
  commits: number;
  counts: { files: number; total_bytes: number };
  contents: Map<string, Buffer>;
  knowledge?: KnowledgeReport;
  riskPathMatches: string[];
}

async function verify(
  options: IngestOptions,
  limits: IngestLimits,
  budget: Budget,
  scratch: string,
  reasons: string[],
): Promise<Verified> {
  const contents = await readInput(options.inputDirectory, limits, budget, reasons);
  if (reasons.length > 0) throw new Rejection(reasons[0]!);

  // result.json is the commit marker; everything else must be referenced by its manifest.
  const resultBytes = contents.get(RESULT_FILE);
  if (resultBytes === undefined) throw new Rejection(`missing-file:${RESULT_FILE}`);
  checkJsonBytes(RESULT_FILE, resultBytes, limits);
  const result = parseJson(RESULT_FILE, resultBytes);
  const validated = validateRunResult(result);
  if (!validated.ok) throw new Rejection("invalid-result");
  const runResult = validated.value;
  const reference = runResult.manifest;
  if (reference === undefined) throw new Rejection("invalid-result");
  if (runResult.artifacts.branch !== undefined && runResult.artifacts.branch !== options.branch) {
    throw new Rejection("branch-mismatch");
  }

  const manifestBytes = contents.get(reference.file);
  if (manifestBytes === undefined) throw new Rejection(`missing-file:${reference.file}`);
  if (sha256(manifestBytes) !== reference.sha256) throw new Rejection(`digest-mismatch:${reference.file}`);
  checkJsonBytes(reference.file, manifestBytes, limits);
  const artifacts = parseManifest(reference.file, manifestBytes);

  const allowed = new Set([RESULT_FILE, reference.file, ...Object.keys(artifacts)]);
  for (const name of Object.keys(artifacts)) {
    checkName(name);
    const bytes = contents.get(name);
    if (bytes === undefined) reasons.push(`missing-file:${name}`);
    else if (sha256(bytes) !== artifacts[name]) reasons.push(`digest-mismatch:${name}`);
  }
  for (const name of contents.keys()) {
    if (!allowed.has(name)) reasons.push(`unexpected-file:${name}`);
  }
  for (const required of [EVENTS_FILE]) {
    if (!contents.has(required)) reasons.push(`missing-file:${required}`);
    else if (artifacts[required] === undefined) reasons.push(`missing-manifest-entry:${required}`);
  }
  if ((runResult.status === "succeeded" || runResult.status === "split_proposed") && (!contents.has(BUNDLE_FILE) || artifacts[BUNDLE_FILE] === undefined)) {
    reasons.push("bundle-missing");
  }
  // no_changes means the run added no commit, so it has nothing to publish.
  if (runResult.status === "no_changes" && (contents.has(BUNDLE_FILE) || artifacts[BUNDLE_FILE] !== undefined)) {
    reasons.push("bundle-unexpected");
  }
  const eventsBytes = contents.get(EVENTS_FILE);
  if (eventsBytes !== undefined) validateEvents(eventsBytes, limits, reasons);
  if (reasons.length > 0) throw new Rejection(reasons[0]!);

  const counts = {
    files: contents.size,
    total_bytes: [...contents.values()].reduce((sum, bytes) => sum + bytes.length, 0),
  };
  const bundleBytes = contents.get(BUNDLE_FILE);
  if (bundleBytes === undefined) {
    return { status: runResult.status, tip: null, commits: 0, counts, contents, riskPathMatches: [] };
  }
  const splitDocument = runResult.status === "split_proposed" ? runResult.artifacts.doc_path ?? "" : undefined;
  const bundle = await verifyBundle(bundleBytes, options, limits, budget, scratch, reasons, splitDocument);
  if (reasons.length > 0) throw new Rejection(reasons[0]!);
  const knowledge = options.knowledge === undefined && !contents.has(KNOWLEDGE_BUNDLE_FILE) && runResult.artifacts.knowledge_branch === undefined
    ? undefined
    : {
      touched_paths: [...bundle.touched].filter((path) => isKnowledgeFile(path, options.knowledge?.paths ?? [])).sort(),
      ...await knowledgeProposal(contents.get(KNOWLEDGE_BUNDLE_FILE), runResult, options, budget, scratch),
    };
  return {
    status: runResult.status, tip: bundle.tip, commits: bundle.commits, counts, contents, riskPathMatches: bundle.riskPathMatches,
    ...(knowledge === undefined ? {} : { knowledge }),
  };
}

/**
 * Verifies the knowledge branch's thin bundle in the repository that already holds the work branch (and so the base
 * commit). Every commit of `base..tip` may only add or modify regular `.md` knowledge files within the pinned paths,
 * and the net change may only add as many lines and bytes as the settings allow. Any failure rejects the proposal only.
 */
async function knowledgeProposal(
  bytes: Buffer | undefined,
  runResult: RunResult,
  options: IngestOptions,
  budget: Budget,
  scratch: string,
): Promise<Pick<KnowledgeReport, "proposal">> {
  const proposal = options.knowledge?.proposal;
  const named = runResult.artifacts.knowledge_branch;
  if (bytes === undefined && named === undefined) return {};
  const rejected = (reason: string) => ({ proposal: { verdict: "reject" as const, reasons: [reason], tip: null, files: [] } });
  if (bytes === undefined) return rejected("knowledge-bundle-missing");
  if (runResult.status !== "succeeded" || proposal === undefined || named !== proposal.branch || !isAllowedBranch(proposal.branch)) {
    return rejected("knowledge-unexpected");
  }
  const reasons: string[] = [];
  const repository = join(scratch, "repository.git");
  const git = (arguments_: string[], allowed: number[] = [0]) => gitStep(arguments_, repository, budget, allowed);
  const ref = `refs/heads/${proposal.branch}`;
  let tip: string | null = null;
  const files: Array<{ path: string; added_lines: number }> = [];
  try {
    const bundlePath = join(scratch, KNOWLEDGE_BUNDLE_FILE);
    await writeExclusive(bundlePath, bytes);
    await git(["bundle", "verify", bundlePath]);
    const heads = (await git(["bundle", "list-heads", bundlePath])).stdout.split("\n").filter((line) => line.length > 0)
      .map((line) => line.split(" ")[1] ?? "");
    if (heads.length !== 1 || heads[0] !== ref) throw new Rejection("knowledge-bundle-invalid");
    // No detached auto maintenance, as for the work branch's fetch.
    await git(["-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "-c", "maintenance.auto=false", "-c", "gc.auto=0",
      "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", bundlePath, `${ref}:${ref}`]);
    tip = (await git(["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
    if (tip === options.base) throw new Rejection("knowledge-zero-commits");
    if ((await git(["merge-base", "--is-ancestor", options.base, tip], [0, 1])).exitCode !== 0) throw new Rejection("knowledge-not-descendant");
    const commits = (await git(["rev-list", "--reverse", `${options.base}..${tip}`])).stdout.split("\n").filter((line) => line.length > 0);
    for (const commit of commits) {
      // Every commit, not only the net diff: a file touched and restored later still enters the merged history.
      const raw = (await git(["diff-tree", "-r", "-m", "--root", "--no-commit-id", "--no-renames", "--raw", "-z", commit])).stdout.split("\0");
      for (let index = 0; index + 1 < raw.length; index += 1) {
        const meta = raw[index] ?? "";
        if (!meta.startsWith(":")) continue;
        const [, newMode, , , status] = meta.split(" ");
        index += 1;
        const path = raw[index] ?? "";
        const problem = gitPathProblem(path);
        if (problem !== undefined) reasons.push(`knowledge-${problem}`);
        else if (!isKnowledgeFile(path, options.knowledge?.paths ?? []) || matchesAnyPattern(path, DEFAULT_AUTO_EXEC_PATHS)) {
          reasons.push(`knowledge-not-knowledge-file:${path}`);
        }
        if (status !== "A" && status !== "M") reasons.push(`knowledge-not-addition:${path}`);
        else if (newMode !== "100644") reasons.push(`knowledge-mode:${path}`);
      }
      // Append only, in every commit: a modification may not remove a line, not even one a later commit restores.
      const numstat = (await git(["diff-tree", "-r", "-m", "--root", "--no-commit-id", "--no-renames", "--numstat", commit])).stdout;
      for (const line of numstat.split("\n").filter((entry) => entry.length > 0)) {
        const [, deleted, path] = line.split("\t");
        if (deleted !== "0") reasons.push(`knowledge-not-append:${path ?? ""}`);
      }
    }
    // Net added lines from numstat; added bytes from the "+" lines inside the hunks of a zero-context diff.
    let addedLines = 0;
    for (const line of (await git(["diff", "--numstat", "--no-renames", options.base, tip])).stdout.split("\n").filter((entry) => entry.length > 0)) {
      const [added, , path] = line.split("\t");
      const count = Number(added);
      if (!Number.isSafeInteger(count)) reasons.push("knowledge-binary");
      else {
        addedLines += count;
        files.push({ path: path ?? "", added_lines: count });
      }
    }
    const addedBytes = addedHunkBytes((await git(["diff", "--unified=0", "--no-color", "--no-renames", options.base, tip])).stdout);
    if (addedLines > proposal.maxAddedLines) reasons.push("knowledge-too-many-lines");
    if (addedBytes > proposal.maxBytes) reasons.push("knowledge-too-many-bytes");
  } catch (error: unknown) {
    if (error instanceof Rejection) reasons.push(error.reason === "bundle-invalid" ? "knowledge-bundle-invalid" : error.reason);
    else throw error;
  }
  return {
    proposal: reasons.length === 0
      ? { verdict: "accept", reasons: [], tip, files }
      : { verdict: "reject", reasons: unique(reasons), tip: null, files: [] },
  };
}

async function readInput(
  directory: string,
  limits: IngestLimits,
  budget: Budget,
  reasons: string[],
): Promise<Map<string, Buffer>> {
  const rootStat = await lstat(directory);
  if (!rootStat.isDirectory()) throw new Rejection("not-directory");
  const names = await readdir(directory);
  if (names.length > limits.maxFiles) throw new Rejection("too-many-files");

  const sizes = new Map<string, number>();
  for (const name of names) {
    budget.remainingMs();
    const nameReason = nameProblem(name);
    if (nameReason !== undefined) {
      reasons.push(nameReason);
      continue;
    }
    const stats = await lstat(join(directory, name));
    if (stats.isSymbolicLink()) reasons.push(`symlink:${name}`);
    else if (stats.isDirectory()) reasons.push(`unexpected-directory:${name}`);
    else if (!stats.isFile()) reasons.push(`special-file:${name}`);
    else if (stats.nlink > 1) reasons.push(`hardlink:${name}`);
    else if (stats.size > fileLimit(name, limits)) reasons.push(`too-large:${name}`);
    else sizes.set(name, stats.size);
  }
  if (reasons.length > 0) return new Map();
  const total = [...sizes].filter(([name]) => name !== BUNDLE_FILE).reduce((sum, [, size]) => sum + size, 0);
  if (total > limits.maxTotalBytes) throw new Rejection("total-too-large");

  const contents = new Map<string, Buffer>();
  for (const name of sizes.keys()) {
    budget.remainingMs();
    contents.set(name, await readRegularFile(join(directory, name), name, fileLimit(name, limits), reasons));
  }
  return contents;
}

function fileLimit(name: string, limits: IngestLimits): number {
  return name === BUNDLE_FILE ? limits.maxBundleBytes : limits.maxFileBytes;
}

async function readRegularFile(path: string, name: string, maxBytes: number, reasons: string[]): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink > 1) {
      reasons.push(`unstable-file:${name}`);
      return Buffer.alloc(0);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        reasons.push(`too-large:${name}`);
        return Buffer.alloc(0);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

function nameProblem(name: string): string | undefined {
  if (/[\x00-\x1f\x7f]/.test(name)) return "invalid-name";
  if (name.length === 0 || name.startsWith("/") || name.includes("\\") || name.split("/").includes("..")
    || name.includes("/") || name === "." || name === "..") return "path-escape";
  return undefined;
}

function checkName(name: string): void {
  const problem = nameProblem(name);
  if (problem !== undefined) throw new Rejection(problem);
}

function checkJsonBytes(name: string, bytes: Buffer, limits: IngestLimits): void {
  if (bytes.length > limits.maxJsonBytes) throw new Rejection(`too-large:${name}`);
  if (!jsonDepthWithin(bytes.toString("utf8"), limits.maxJsonDepth)) throw new Rejection(`json-too-deep:${name}`);
}

function parseJson(name: string, bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Rejection(`invalid-json:${name}`);
  }
}

function parseManifest(name: string, bytes: Buffer): Record<string, string> {
  const value = parseJson(name, bytes);
  if (!isRecord(value) || value.schema_version !== 1 || !isRecord(value.artifacts)
    || Object.keys(value).some((key) => key !== "schema_version" && key !== "artifacts")
    || !Object.values(value.artifacts).every((digest) => typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest))) {
    throw new Rejection(`invalid-manifest:${name}`);
  }
  return value.artifacts as Record<string, string>;
}

function validateEvents(bytes: Buffer, limits: IngestLimits, reasons: string[]): void {
  const lines = bytes.toString("utf8").split("\n").filter((line) => line.length > 0);
  for (const line of lines) {
    if (!jsonDepthWithin(line, limits.maxJsonDepth)) {
      reasons.push(`json-too-deep:${EVENTS_FILE}`);
      return;
    }
    let event: unknown;
    try {
      event = JSON.parse(line) as unknown;
    } catch {
      reasons.push(`invalid-json:${EVENTS_FILE}`);
      return;
    }
    if (!validateRunEvent(event).ok) {
      reasons.push(`invalid-event:${EVENTS_FILE}`);
      return;
    }
  }
}

/**
 * Bytes of the added lines of a unified diff, newline included. Only lines inside a hunk count, so an added line whose
 * text starts with "++ " is counted, and a file header ("+++ b/...") never is: a header can only come before the
 * first "@@" of its file.
 */
export function addedHunkBytes(diff: string): number {
  let inHunk = false;
  let bytes = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) bytes += Buffer.byteLength(line.slice(1), "utf8") + 1;
  }
  return bytes;
}

interface BundleVerification {
  tip: string;
  commits: number;
  /** Every path any commit of `base..tip` touched. */
  touched: Set<string>;
  riskPathMatches: string[];
}

async function verifyBundle(
  bytes: Buffer,
  options: IngestOptions,
  limits: IngestLimits,
  budget: Budget,
  scratch: string,
  reasons: string[],
  /** Set for a split_proposed result: the only path the branch may touch, and it must add it. */
  splitDocument?: string,
): Promise<BundleVerification> {
  // Re-write the bytes we digested into the scratch area, so the verified copy is the copied copy.
  const bundlePath = join(scratch, BUNDLE_FILE);
  await writeExclusive(bundlePath, bytes);
  const repository = join(scratch, "repository.git");
  await mkdir(repository, { mode: 0o700 });
  const ref = `refs/heads/${options.branch}`;
  const git = (arguments_: string[], allowed: number[] = [0], input?: string) => gitStep(arguments_, repository, budget, allowed, input);

  await git(["init", "--quiet", "--bare", "."]);
  await git(["bundle", "verify", bundlePath]);
  const heads = (await git(["bundle", "list-heads", bundlePath])).stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split(" ")[1] ?? "");
  if (heads.some((name) => name !== ref)) reasons.push("bundle-extra-ref");
  if (!heads.includes(ref)) throw new Rejection("bundle-invalid");
  // fsck on fetch refuses malformed trees (a `..` or `.git` entry) where git applies it: observed on git 2.54,
  // not on the runner image's git 2.39.5, which accepts such a bundle. gitPathProblem below is the rule that
  // holds in both, so it is the one that must not be weakened.
  // Recent git detaches auto maintenance after a fetch; it would still be writing in the scratch repository when
  // that is removed. Nothing here needs it.
  await git(["-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "-c", "maintenance.auto=false", "-c", "gc.auto=0",
    "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", bundlePath, `${ref}:${ref}`]);

  const tip = (await git(["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
  const baseExists = await git(["cat-file", "-e", `${options.base}^{commit}`], [0, 1, 128]);
  if (baseExists.exitCode !== 0) throw new Rejection("not-descendant");
  if (tip === options.base) throw new Rejection("zero-commits");
  const commits = Number((await git(["rev-list", "--count", `${options.base}..${tip}`])).stdout.trim());
  if (!Number.isInteger(commits) || commits < 1) throw new Rejection("zero-commits");
  const ancestor = await git(["merge-base", "--is-ancestor", options.base, tip], [0, 1]);
  if (ancestor.exitCode !== 0) throw new Rejection("not-descendant");

  // Expanded size of what the branch adds: object headers give the uncompressed size without
  // inflating the blobs. Objects below base come with the full-history bundle and are not counted.
  const added = (await git(["rev-list", "--objects", `${options.base}..${tip}`])).stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split(" ")[0] ?? "");
  const addedSizes = added.length === 0
    ? []
    : (await git(["cat-file", "--batch-check=%(objectsize)"], [0], `${added.join("\n")}\n`)).stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map(Number);
  if (addedSizes.some((size) => !Number.isSafeInteger(size)) || addedSizes.reduce((sum, size) => sum + size, 0) > limits.maxTotalBytes) {
    throw new Rejection("total-too-large");
  }

  // Every commit is checked, not only the final diff. A path added by one commit and removed by a later
  // one is absent from base..tip, yet the earlier commit still carries it into any checkout or merge.
  const touched = new Set<string>();
  const commitIds = (await git(["rev-list", "--reverse", `${options.base}..${tip}`])).stdout
    .split("\n")
    .filter((line) => line.length > 0);
  for (const commit of commitIds) {
    // -m reports a merge against each parent. Raw entries carry each path's new mode, and paths are read
    // from the entry after each meta record, so a path that starts with ":" is never taken for a meta record.
    const raw = (await git(["diff-tree", "-r", "-m", "--root", "--no-commit-id", "--no-renames", "--raw", "-z", commit])).stdout.split("\0");
    for (let index = 0; index + 1 < raw.length; index += 1) {
      const meta = raw[index] ?? "";
      if (!meta.startsWith(":")) continue;
      const newMode = meta.split(" ")[1];
      index += 1;
      const path = raw[index] ?? "";
      touched.add(path);
      const problem = gitPathProblem(path);
      if (problem !== undefined) reasons.push(problem);
      if (matchesAnyPattern(path, limits.autoExecPaths)) reasons.push(`auto-exec-path:${path}`);
      // A symbolic link in the branch is refused: a host checkout of it can point at any file on the
      // host, such as /etc/passwd or the output volume.
      if (newMode === "120000") reasons.push(`symlink:${path}`);
    }
  }
  if (splitDocument !== undefined) {
    // Every commit, not only the net diff: a commit that adds code and a later one that removes it would
    // still carry the code into the history of the merged pull request.
    const finalChange = (await git(["diff", "--name-status", "--no-renames", "-z", options.base, tip])).stdout;
    if (!SPLIT_DESIGN_DOCUMENT.test(splitDocument) || touched.size !== 1 || !touched.has(splitDocument)
      || finalChange !== `A\0${splitDocument}\0`) {
      reasons.push("split-not-design-only");
    }
  }
  const rules = [...new Set([...ALWAYS_HIGH_RISK_PATHS, ...(options.highRiskPaths ?? [])])];
  const riskPathMatches = rules.filter((rule) => [...touched].some((path) => matchesPattern(path, rule)));
  return { tip, commits, riskPathMatches, touched };
}

/** Runs git on the untrusted bundle. A timeout ends the whole run; any other failure rejects the bundle. */
async function gitStep(arguments_: string[], cwd: string, budget: Budget, allowed: number[], input?: string) {
  try {
    return await runGit(arguments_, {
      cwd,
      timeoutMs: budget.remainingMs(),
      allowedExitCodes: allowed,
      ...(input === undefined ? {} : { input }),
    });
  } catch (error: unknown) {
    if (error instanceof GitCommandError && error.kind === "timeout") throw new BudgetExceeded();
    if (error instanceof GitCommandError) throw new Rejection("bundle-invalid");
    throw error;
  }
}

/**
 * Paths a host checkout must never receive from the agent: absolute, empty or dot components, `..`,
 * a `.git` component (case-insensitive, with NTFS trailing dots and spaces ignored), or a backslash.
 * Git itself accepts some of these in a crafted tree, so they are refused here, not left to the client.
 */
export function gitPathProblem(path: string): string | undefined {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return `path-escape:${path}`;
  for (const component of path.split("/")) {
    if (component === "" || component === "." || component === "..") return `path-escape:${path}`;
    if (component.toLowerCase().replace(/[. ]+$/, "") === ".git") return `path-escape:${path}`;
  }
  return undefined;
}

/** Rejects nesting deeper than `maxDepth` by scanning brackets outside strings, before any parse. */
export function jsonDepthWithin(text: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") inString = true;
    else if (character === "[" || character === "{") {
      depth += 1;
      if (depth > maxDepth) return false;
    } else if (character === "]" || character === "}") depth -= 1;
  }
  return true;
}

async function writeExclusive(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateLimits(limits: IngestLimits): void {
  for (const key of ["maxTotalBytes", "maxFiles", "maxFileBytes", "maxBundleBytes", "maxJsonDepth", "maxJsonBytes", "wallClockMs"] as const) {
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value < 1) throw new IngestUsageError(`${key} must be a positive integer`);
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
