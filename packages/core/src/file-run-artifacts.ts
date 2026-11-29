import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { validateRunResult, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import type { RunArtifacts } from "./ports.js";

interface Manifest { schema_version: 1; artifacts: Record<string, string> }

/**
 * Host-side caps on what is read from the quarantine directory. The runner
 * writes these files, but the host reads them after untrusted code ran, so
 * every read is bounded before its bytes are parsed or hashed.
 */
export interface RunArtifactLimits {
  maxResultBytes: number;
  maxManifestBytes: number;
  maxArtifactBytes: number;
  maxArtifactCount: number;
  maxTotalBytes: number;
}

export const DEFAULT_RUN_ARTIFACT_LIMITS: RunArtifactLimits = {
  maxResultBytes: 256 * 1024,
  maxManifestBytes: 256 * 1024,
  maxArtifactBytes: 16 * 1024 * 1024,
  maxArtifactCount: 64,
  maxTotalBytes: 64 * 1024 * 1024,
};

export class FileRunArtifacts implements RunArtifacts {
  readonly #limits: RunArtifactLimits;

  constructor(private readonly root: string, limits: Partial<RunArtifactLimits> = {}) {
    this.#limits = { ...DEFAULT_RUN_ARTIFACT_LIMITS, ...limits };
  }

  async writeRequest(request: RunRequest): Promise<string> {
    const directory = join(this.root, safeRunId(request.run_id));
    if (request.workspace.artifact_dir !== directory) throw new Error("Request artifact directory does not match run id");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const path = join(directory, "request.json");
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(`${JSON.stringify(request)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    return path;
  }

  readResult(runId: string): Promise<unknown> {
    return verifyRunArtifactDirectory(join(this.root, safeRunId(runId)), runId, this.#limits);
  }

  async writeResult(_result: RunResult): Promise<void> {
    throw new Error("Only the runner artifact publisher may write results");
  }
}

export async function verifyRunArtifactDirectory(
  directory: string,
  runId: string,
  limits: RunArtifactLimits = DEFAULT_RUN_ARTIFACT_LIMITS,
): Promise<RunResult> {
  return (await verifyDirectory(directory, runId, limits)).result;
}

/**
 * Verifies the whole artifact directory and returns the bytes of one manifested artifact from that
 * same read, so the caller never re-opens a file after its digest was checked. Undefined when the
 * manifest does not list the name.
 */
export async function readVerifiedRunArtifact(
  directory: string,
  runId: string,
  name: string,
  limits: RunArtifactLimits = DEFAULT_RUN_ARTIFACT_LIMITS,
): Promise<Buffer | undefined> {
  return (await verifyDirectory(directory, runId, limits, name)).kept;
}

async function verifyDirectory(
  directory: string,
  runId: string,
  limits: RunArtifactLimits,
  keep?: string,
): Promise<{ result: RunResult; kept?: Buffer }> {
  const resultBytes = await readBytes(join(directory, "result.json"), limits.maxResultBytes);
  const result = parseJsonBytes("result.json", resultBytes);
  const validated = validateRunResult(result);
  if (!validated.ok) throw new Error(`Invalid run result: ${validated.errors.join("; ")}`);
  if (validated.value.run_id !== runId) throw new Error("Result run id does not match artifact directory");
  const reference = validated.value.manifest;
  if (reference === undefined) throw new Error("Authenticated result manifest is required");
  const manifestBytes = await readBytes(join(directory, reference.file), limits.maxManifestBytes);
  if (createHash("sha256").update(manifestBytes).digest("hex") !== reference.sha256) {
    throw new Error("Result manifest digest does not match");
  }
  const manifest = parseManifest(manifestBytes);
  const names = Object.keys(manifest.artifacts);
  if (names.length > limits.maxArtifactCount) throw new Error("Manifest lists too many artifacts");
  let total = resultBytes.length + manifestBytes.length;
  let kept: Buffer | undefined;
  for (const [name, expectedDigest] of Object.entries(manifest.artifacts)) {
    if (!isSafeArtifactName(name)) throw new Error("Manifest contains an unsafe artifact path");
    const bytes = await readBytes(join(directory, name), limits.maxArtifactBytes);
    total += bytes.length;
    if (total > limits.maxTotalBytes) throw new Error("Artifacts exceed the total size limit");
    if (createHash("sha256").update(bytes).digest("hex") !== expectedDigest) throw new Error(`Artifact digest does not match: ${name}`);
    if (name === keep) kept = bytes;
  }
  const allowed = new Set(["request.json", "result.json", reference.file, ...names]);
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length > allowed.size) throw new Error("Artifact directory has too many entries");
  for (const entry of entries) {
    if (!entry.isFile() || !allowed.has(entry.name)) throw new Error(`Unmanifested artifact entry: ${entry.name}`);
  }
  return kept === undefined ? { result: validated.value } : { result: validated.value, kept };
}

/**
 * Reads one regular file without following symlinks, refusing anything larger
 * than `maxBytes` (checked on the open descriptor and while reading).
 */
async function readBytes(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new Error(`Artifact must be a regular file: ${basename(path)}`);
    if (metadata.size > maxBytes) throw new Error(`Artifact is too large: ${basename(path)}`);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error(`Artifact is too large: ${basename(path)}`);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks);
  } finally {
    await file.close();
  }
}

function parseJsonBytes(name: string, bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf8")) as unknown; }
  catch (error: unknown) { throw new Error(`Artifact JSON is unreadable: ${name}`, { cause: error }); }
}

function parseManifest(bytes: Buffer): Manifest {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; }
  catch { throw new Error("Authenticated manifest is invalid JSON"); }
  if (!isRecord(value) || value.schema_version !== 1 || !isRecord(value.artifacts)
    || Object.keys(value).some((key) => key !== "schema_version" && key !== "artifacts")
    || !Object.values(value.artifacts).every((digest) => typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest))) {
    throw new Error("Authenticated manifest is invalid");
  }
  return value as unknown as Manifest;
}

function safeRunId(runId: string): string {
  if (runId.length === 0 || runId.includes("/") || runId.includes("\\") || runId === "." || runId === "..") throw new Error("Invalid run id");
  return runId;
}

function isSafeArtifactName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\")
    && name !== "request.json" && name !== "result.json" && !/^manifest\./.test(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
