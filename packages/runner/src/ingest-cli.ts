import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DEFAULT_INGEST_LIMITS, IngestUsageError, ingestRun, type IngestLimits, type IngestOptions } from "./ingest.js";

/** Exit codes: 0 accept, 1 reject (report written), 2 usage, 3 internal error (no report). */
export const INGEST_EXIT = { accept: 0, reject: 1, usage: 2, internal: 3 } as const;

const USAGE = "Usage: aidd-ingest --input <dir> --output <dir> --base <sha> --branch <aidd/...> "
  + "[--scratch-dir <dir>] [--max-total-bytes n] [--max-files n] [--max-file-bytes n] [--max-bundle-bytes n] "
  + "[--max-json-depth n] [--max-json-bytes n] [--wall-clock-ms n] [--auto-exec-path <pattern>]... [--high-risk-path <pattern>]... "
  + "[--knowledge-path <pattern>]... [--knowledge-branch <aidd/...> --knowledge-max-added-lines n --knowledge-max-bytes n]\n";

const NUMERIC_FLAGS: Record<string, keyof IngestLimits> = {
  "--max-total-bytes": "maxTotalBytes",
  "--max-files": "maxFiles",
  "--max-file-bytes": "maxFileBytes",
  "--max-bundle-bytes": "maxBundleBytes",
  "--max-json-depth": "maxJsonDepth",
  "--max-json-bytes": "maxJsonBytes",
  "--wall-clock-ms": "wallClockMs",
};

export async function runIngestCli(argv: readonly string[]): Promise<number> {
  let options: IngestOptions;
  try {
    options = parseIngestArguments(argv);
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return INGEST_EXIT.usage;
  }
  try {
    const report = await ingestRun(options);
    process.stdout.write(`${JSON.stringify({ verdict: report.verdict, reasons: report.reasons, tip: report.tip })}\n`);
    return report.verdict === "accept" ? INGEST_EXIT.accept : INGEST_EXIT.reject;
  } catch (error: unknown) {
    if (error instanceof IngestUsageError) {
      process.stderr.write(`${error.message}\n${USAGE}`);
      return INGEST_EXIT.usage;
    }
    process.stderr.write(`ingest failed: ${error instanceof Error ? error.name : "unknown error"}\n`);
    return INGEST_EXIT.internal;
  }
}

export function parseIngestArguments(argv: readonly string[]): IngestOptions {
  const values = new Map<string, string>();
  const autoExecPaths: string[] = [];
  const knowledgePaths: string[] = [];
  const knowledgeLimits = new Map<string, number>();
  const highRiskPaths: string[] = [];
  const limits: Partial<IngestLimits> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || value.startsWith("--")) {
      throw new Error(`Flag ${flag ?? "(missing)"} requires a value`);
    }
    if (flag === "--auto-exec-path") {
      autoExecPaths.push(value);
    } else if (flag === "--high-risk-path") {
      highRiskPaths.push(value);
    } else if (flag === "--knowledge-path") {
      knowledgePaths.push(value);
    } else if (flag === "--knowledge-max-added-lines" || flag === "--knowledge-max-bytes") {
      if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${flag} must be a positive integer`);
      knowledgeLimits.set(flag, Number(value));
    } else if (flag in NUMERIC_FLAGS) {
      const key = NUMERIC_FLAGS[flag]!;
      if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${flag} must be a positive integer`);
      Object.assign(limits, { [key]: Number(value) });
    } else if (["--input", "--output", "--base", "--branch", "--scratch-dir", "--knowledge-branch"].includes(flag)) {
      values.set(flag, value);
    } else {
      throw new Error(`Unknown flag ${flag}`);
    }
  }
  const required = ["--input", "--output", "--base", "--branch"] as const;
  for (const flag of required) {
    if (!values.has(flag)) throw new Error(`${flag} is required`);
  }
  if (autoExecPaths.length > 0) limits.autoExecPaths = autoExecPaths;
  const scratchDirectory = values.get("--scratch-dir");
  const knowledgeBranch = values.get("--knowledge-branch");
  const maxAddedLines = knowledgeLimits.get("--knowledge-max-added-lines");
  const maxBytes = knowledgeLimits.get("--knowledge-max-bytes");
  if ((knowledgeBranch === undefined) !== (maxAddedLines === undefined) || (knowledgeBranch === undefined) !== (maxBytes === undefined)) {
    throw new Error("--knowledge-branch, --knowledge-max-added-lines and --knowledge-max-bytes go together");
  }
  if (knowledgeBranch !== undefined && knowledgePaths.length === 0) throw new Error("--knowledge-branch requires --knowledge-path");
  return {
    inputDirectory: values.get("--input")!,
    outputDirectory: values.get("--output")!,
    base: values.get("--base")!,
    branch: values.get("--branch")!,
    limits: { ...DEFAULT_INGEST_LIMITS, ...limits },
    ...(scratchDirectory === undefined ? {} : { scratchDirectory }),
    ...(knowledgePaths.length === 0 ? {} : {
      knowledge: {
        paths: knowledgePaths,
        ...(knowledgeBranch === undefined ? {} : { proposal: { branch: knowledgeBranch, maxAddedLines: maxAddedLines!, maxBytes: maxBytes! } }),
      },
    }),
    ...(highRiskPaths.length === 0 ? {} : { highRiskPaths }),
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) process.exitCode = await runIngestCli(process.argv.slice(2));
