import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

/**
 * The host-prepared, fixed copy of a run's base commit. The controller writes it before launch;
 * the staged runner verifies it before mounting it. Neither side trusts the other's copy alone.
 */
export const PREPARED_BASE_FILE = "base.json";
export const PREPARED_INPUT_DIRECTORY = "input";
export const PREPARED_BUNDLE_FILE = "base.bundle";

export interface PreparedBase {
  schema_version: 1;
  repository: string;
  base_sha: string;
  bundle_sha256: string;
}

const MAX_RECORD_BYTES = 4 * 1024;
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024 * 1024;

/** Reads base.json and verifies that the bundle still matches its recorded digest. */
export async function readPreparedBase(directory: string, repository: string): Promise<PreparedBase> {
  const record = parsePreparedBase(await readBounded(join(directory, PREPARED_BASE_FILE), MAX_RECORD_BYTES));
  if (record.repository.toLowerCase() !== repository.toLowerCase()) {
    throw new Error("Prepared base repository does not match the request");
  }
  const bundle = await readBounded(join(directory, PREPARED_INPUT_DIRECTORY, PREPARED_BUNDLE_FILE), MAX_BUNDLE_BYTES);
  if (createHash("sha256").update(bundle).digest("hex") !== record.bundle_sha256) {
    throw new Error("Prepared base bundle digest does not match");
  }
  return record;
}

function parsePreparedBase(bytes: Buffer): PreparedBase {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("Prepared base record is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Prepared base record is invalid");
  const record = value as Record<string, unknown>;
  const allowed = ["schema_version", "repository", "base_sha", "bundle_sha256"];
  if (Object.keys(record).some((key) => !allowed.includes(key))
    || record.schema_version !== 1
    || typeof record.repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(record.repository)
    || typeof record.base_sha !== "string" || !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(record.base_sha)
    || typeof record.bundle_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.bundle_sha256)) {
    throw new Error("Prepared base record is invalid");
  }
  return record as unknown as PreparedBase;
}

/** Reads one regular file without following links, refusing anything over `maxBytes`. */
export async function readBounded(path: string, maxBytes: number): Promise<Buffer> {
  const metadata = await lstat(path);
  if (!metadata.isFile()) throw new Error("Expected a regular file");
  if (metadata.size > maxBytes) throw new Error("File is too large");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) throw new Error("File is too large");
    return bytes;
  } finally {
    await handle.close();
  }
}

