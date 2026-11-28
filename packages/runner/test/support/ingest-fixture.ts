import { createHash } from "node:crypto";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commitFile, git, makeRepository, temporaryDirectory } from "./git-fixture.js";

export const FIXTURE_BRANCH = "aidd/issue-7";

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface ProducedRun {
  inputDirectory: string;
  outputDirectory: string;
  base: string;
  tip: string;
  bundlePath: string;
}

export interface ProduceOptions {
  status?: "succeeded" | "blocked";
  /** Leaves the bundle out of the manifest and the directory entirely. */
  omitBundle?: boolean;
  /** Replaces the bundle bytes with a non-bundle, still listed in the manifest. */
  corruptBundle?: boolean;
  /** Extra commit content, e.g. a workflow file, added on the branch after base. */
  branchFiles?: Record<string, string | Buffer>;
  /** Symbolic links committed on the branch, as path -> link target. Each one is its own commit. */
  branchSymlinks?: Record<string, string>;
  /** Content committed to main before the branch, so it is history the bundle carries but the branch does not add. */
  baseFiles?: Record<string, string | Buffer>;
  events?: string[];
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
  const inputDirectory = join(root, "output");
  await mkdir(inputDirectory, { recursive: true });
  const bundlePath = join(inputDirectory, "branch.bundle");
  git(workspace, ["bundle", "create", bundlePath, `refs/heads/${FIXTURE_BRANCH}`]);
  if (options.corruptBundle === true) await writeFile(bundlePath, "not a git bundle\n");
  const eventsText = (options.events ?? [
    JSON.stringify({ schema_version: 1, run_id: "run-1", type: "phase_started", occurred_at: "2026-11-28T00:00:00.000Z", phase: "implement" }),
  ]).map((line) => `${line}\n`).join("");
  await writeFile(join(inputDirectory, "events.ndjson"), eventsText);
  const artifacts: Record<string, string> = { "events.ndjson": sha256(eventsText) };
  if (options.omitBundle === true) await rm(bundlePath);
  else artifacts["branch.bundle"] = sha256(await readFile(bundlePath));
  const manifest = await writeManifest(inputDirectory, artifacts);
  await writeResult(inputDirectory, { file: manifest.file, sha256: manifest.sha256 }, options.status ?? "succeeded");
  return { inputDirectory, outputDirectory: join(root, "ingested"), base, tip, bundlePath };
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
): Promise<void> {
  const result = {
    schema_version: 1,
    run_id: "run-1",
    status,
    finished_at: "2026-11-28T00:00:00.000Z",
    artifacts: { branch: FIXTURE_BRANCH },
    manifest,
    ...extra,
  };
  await writeFile(join(directory, "result.json"), `${JSON.stringify(result)}\n`);
}

export async function readReport(outputDirectory: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(outputDirectory, "ingest-report.json"), "utf8")) as Record<string, unknown>;
}

