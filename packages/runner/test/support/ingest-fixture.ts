import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AUTHOR_ENV, commitFile, git, makeRepository, temporaryDirectory } from "./git-fixture.js";

export const FIXTURE_BRANCH = "aidd/issue-7";
export const FIXTURE_KNOWLEDGE_BRANCH = "aidd/issue-7-knowledge";

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface BranchStep {
  path: string;
  contents?: string | Buffer;
  symlink?: string;
  remove?: boolean;
  renameTo?: string;
}

export interface ProducedRun {
  inputDirectory: string;
  outputDirectory: string;
  base: string;
  tip: string;
  bundlePath: string;
}

export interface ProduceOptions {
  status?: "succeeded" | "blocked" | "split_proposed" | "no_changes";
  /** Leaves the bundle out of the manifest and the directory entirely. */
  omitBundle?: boolean;
  /** Replaces the bundle bytes with a non-bundle, still listed in the manifest. */
  corruptBundle?: boolean;
  /** Extra commit content, e.g. a workflow file, added on the branch after base. */
  branchFiles?: Record<string, string | Buffer>;
  /** Symbolic links committed on the branch, as path -> link target. Each one is its own commit. */
  branchSymlinks?: Record<string, string>;
  /**
   * Further branch commits, one per step, applied after branchFiles and branchSymlinks. A step writes a
   * file, replaces a path with a symbolic link (a type change when the path was a file), deletes a path,
   * or renames it first. A later step can undo an earlier one, which a final-diff check would not see.
   */
  branchSteps?: BranchStep[];
  /**
   * Adds one commit whose tree holds these top-level entry names exactly as given, bypassing git's own
   * path checks (`hash-object --literally`). Used to craft `..` and `.git` entries.
   */
  rawTreeNames?: string[];
  /** Content committed to main before the branch, so it is history the bundle carries but the branch does not add. */
  baseFiles?: Record<string, string | Buffer>;
  /** Extra result artifacts, e.g. a split proposal's doc_path. */
  resultArtifacts?: Record<string, string>;
  /**
   * In the producing workspace, replaces the branch tip (git replace) with a commit that only adds this
   * path to base, so a check that honours replacements would see a design-only branch.
   */
  replaceTipWithOnly?: string;
  events?: string[];
  /**
   * Commits for a knowledge branch made from base (Issue #30), one per step. Writes `knowledge.bundle` as a thin
   * bundle of base..tip, lists it in the manifest, and names the branch in the result's knowledge_branch.
   */
  knowledgeSteps?: BranchStep[];
  roots: string[];
}

/**
 * Builds a valid run output directory: a branch with one commit on top of base,
 * a bundle, events, the manifest, and result.json referencing the manifest.
 */
export async function produceRun(options: ProduceOptions): Promise<ProducedRun> {
  const root = await temporaryDirectory(options.roots);
  const workspace = join(root, "work");
  let { base } = await makeRepository(workspace);
  for (const [path, contents] of Object.entries(options.baseFiles ?? {})) {
    base = await commitFile(workspace, path, contents, `base ${path}`);
  }
  git(workspace, ["checkout", "-q", "-b", FIXTURE_BRANCH]);
  const files = options.branchFiles ?? { "src/feature.txt": "feature\n" };
  let tip = base;
  for (const [path, contents] of Object.entries(files)) {
    tip = await commitFile(workspace, path, contents, `change ${path}`);
  }
  for (const [path, target] of Object.entries(options.branchSymlinks ?? {})) {
    await symlink(target, join(workspace, path));
    git(workspace, ["add", path]);
    git(workspace, ["commit", "-q", "-m", `link ${path}`]);
    tip = git(workspace, ["rev-parse", "HEAD"]);
  }
  tip = await applySteps(workspace, options.branchSteps ?? [], tip);
  if (options.rawTreeNames !== undefined) {
    const blob = execFileSync("git", ["-C", workspace, "hash-object", "-w", "--stdin"], { input: "raw\n", encoding: "utf8" }).trim();
    // Git requires tree entries in byte order; an unsorted tree is rejected by fsck for an unrelated reason.
    const names = [...options.rawTreeNames].sort((first, second) => Buffer.compare(Buffer.from(first), Buffer.from(second)));
    const entries = names.map((name) => Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(blob, "hex")]));
    const tree = execFileSync("git", ["-C", workspace, "hash-object", "-t", "tree", "--literally", "-w", "--stdin"], { input: Buffer.concat(entries), encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["-C", workspace, "commit-tree", tree, "-p", tip, "-m", "raw tree"], { encoding: "utf8", env: { ...process.env, ...AUTHOR_ENV } }).trim();
    git(workspace, ["update-ref", `refs/heads/${FIXTURE_BRANCH}`, commit]);
    tip = commit;
  }
  if (options.replaceTipWithOnly !== undefined) {
    const path = options.replaceTipWithOnly;
    git(workspace, ["checkout", "-q", "-b", "fixture-fake", base]);
    const fake = await commitFile(workspace, path, "design\n", `fake ${path}`);
    git(workspace, ["checkout", "-q", FIXTURE_BRANCH]);
    git(workspace, ["replace", tip, fake]);
  }
  const inputDirectory = join(root, "output");
  await mkdir(inputDirectory, { recursive: true });
  const bundlePath = join(inputDirectory, "branch.bundle");
  git(workspace, ["bundle", "create", bundlePath, `refs/heads/${FIXTURE_BRANCH}`]);
  if (options.corruptBundle === true) await writeFile(bundlePath, "not a git bundle\n");
  if (options.knowledgeSteps !== undefined) {
    git(workspace, ["checkout", "-q", "-b", FIXTURE_KNOWLEDGE_BRANCH, base]);
    await applySteps(workspace, options.knowledgeSteps, base);
    git(workspace, ["bundle", "create", join(inputDirectory, "knowledge.bundle"), `refs/heads/${FIXTURE_KNOWLEDGE_BRANCH}`, `^${base}`]);
    git(workspace, ["checkout", "-q", FIXTURE_BRANCH]);
  }
  const eventsText = (options.events ?? [
    JSON.stringify({ schema_version: 1, run_id: "run-1", type: "phase_started", occurred_at: "2026-11-28T00:00:00.000Z", phase: "implement" }),
  ]).map((line) => `${line}\n`).join("");
  await writeFile(join(inputDirectory, "events.ndjson"), eventsText);
  const artifacts: Record<string, string> = { "events.ndjson": sha256(eventsText) };
  if (options.omitBundle === true) await rm(bundlePath);
  else artifacts["branch.bundle"] = sha256(await readFile(bundlePath));
  if (options.knowledgeSteps !== undefined) artifacts["knowledge.bundle"] = sha256(await readFile(join(inputDirectory, "knowledge.bundle")));
  const manifest = await writeManifest(inputDirectory, artifacts);
  await writeResult(inputDirectory, { file: manifest.file, sha256: manifest.sha256 }, options.status ?? "succeeded", {}, {
    ...(options.knowledgeSteps === undefined ? {} : { knowledge_branch: FIXTURE_KNOWLEDGE_BRANCH }),
    ...options.resultArtifacts,
  });
  return { inputDirectory, outputDirectory: join(root, "ingested"), base, tip, bundlePath };
}

async function applySteps(workspace: string, steps: BranchStep[], start: string): Promise<string> {
  let tip = start;
  for (const step of steps) {
    const current = step.renameTo ?? step.path;
    if (step.renameTo !== undefined) git(workspace, ["mv", "-f", step.path, step.renameTo]);
    if (step.remove === true) git(workspace, ["rm", "-q", "-f", current]);
    if (step.symlink !== undefined) {
      await rm(join(workspace, current), { force: true });
      await symlink(step.symlink, join(workspace, current));
      git(workspace, ["add", current]);
    } else if (step.contents !== undefined) {
      await mkdir(dirname(join(workspace, current)), { recursive: true });
      await writeFile(join(workspace, current), step.contents);
      git(workspace, ["add", current]);
    }
    git(workspace, ["commit", "-q", "--allow-empty", "-m", `step ${current}`]);
    tip = git(workspace, ["rev-parse", "HEAD"]);
  }
  return tip;
}

export async function writeManifest(directory: string, artifacts: Record<string, string>): Promise<{ file: string; sha256: string; bytes: string }> {
  const bytes = `${JSON.stringify({ schema_version: 1, artifacts })}\n`;
  const digest = sha256(bytes);
  const file = `manifest.${digest}.json`;
  await writeFile(join(directory, file), bytes);
  return { file, sha256: digest, bytes };
}

export async function writeResult(
  directory: string,
  manifest: { file: string; sha256: string },
  status: string,
  extra: Record<string, unknown> = {},
  resultArtifacts: Record<string, string> = {},
): Promise<void> {
  const result = {
    schema_version: 1,
    run_id: "run-1",
    status,
    finished_at: "2026-11-28T00:00:00.000Z",
    artifacts: { branch: FIXTURE_BRANCH, ...resultArtifacts },
    manifest,
    ...extra,
  };
  await writeFile(join(directory, "result.json"), `${JSON.stringify(result)}\n`);
}

export async function readReport(outputDirectory: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(outputDirectory, "ingest-report.json"), "utf8")) as Record<string, unknown>;
}

