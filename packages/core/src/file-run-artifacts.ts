import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { validateRunResult, type RunRequest, type RunResult } from "@aidd-autopilot/contracts";
import type { RunArtifacts } from "./ports.js";

interface Manifest { schema_version: 1; artifacts: Record<string, string> }

export class FileRunArtifacts implements RunArtifacts {
  constructor(private readonly root: string) {}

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
    return verifyRunArtifactDirectory(join(this.root, safeRunId(runId)), runId);
  }

  async writeResult(_result: RunResult): Promise<void> {
    throw new Error("Only the runner artifact publisher may write results");
  }
}

export async function verifyRunArtifactDirectory(directory: string, runId: string): Promise<RunResult> {
  const result = await readJsonFile(join(directory, "result.json"));
  const validated = validateRunResult(result);
  if (!validated.ok) throw new Error(`Invalid run result: ${validated.errors.join("; ")}`);
  if (validated.value.run_id !== runId) throw new Error("Result run id does not match artifact directory");
  const reference = validated.value.manifest;
  if (reference === undefined) throw new Error("Authenticated result manifest is required");
  const manifestBytes = await readBytes(join(directory, reference.file));
  if (createHash("sha256").update(manifestBytes).digest("hex") !== reference.sha256) {
    throw new Error("Result manifest digest does not match");
  }
  const manifest = parseManifest(manifestBytes);
  for (const [name, expectedDigest] of Object.entries(manifest.artifacts)) {
    if (!isSafeArtifactName(name)) throw new Error("Manifest contains an unsafe artifact path");
    const actualDigest = createHash("sha256").update(await readBytes(join(directory, name))).digest("hex");
    if (actualDigest !== expectedDigest) throw new Error(`Artifact digest does not match: ${name}`);
  }
  const allowed = new Set(["request.json", "result.json", reference.file, ...Object.keys(manifest.artifacts)]);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !allowed.has(entry.name)) throw new Error(`Unmanifested artifact entry: ${entry.name}`);
  }
  return validated.value;
}

async function readBytes(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new Error(`Artifact must be a regular file: ${basename(path)}`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  try { return JSON.parse((await readBytes(path)).toString("utf8")) as unknown; }
  catch (error: unknown) { throw new Error(`Artifact JSON is unreadable: ${basename(path)}`, { cause: error }); }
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
