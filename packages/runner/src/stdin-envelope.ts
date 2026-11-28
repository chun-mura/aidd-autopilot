import type { Readable } from "node:stream";

/**
 * Reads one JSON line of input from a stream (the publish stage's stdin) and
 * validates it as `{ schema: "aidd-runner-secrets/v1", ...requiredFields }`.
 * Error messages name fields and limits only. They never include a value or the
 * raw input.
 */

export const ENVELOPE_SCHEMA = "aidd-runner-secrets/v1";

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

export interface EnvelopeOptions {
  /** Hard cap on bytes read before the newline. */
  maxBytes: number;
  timeoutMs: number;
}

export async function readStdinEnvelope(
  stream: Readable,
  requiredFields: readonly string[],
  options: EnvelopeOptions,
): Promise<Record<string, string>> {
  const line = await withTimeout(readFirstLine(stream, options.maxBytes), options.timeoutMs, () => stream.destroy());
  return parseEnvelope(line, requiredFields);
}

async function readFirstLine(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let consumed = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    const newline = buffer.indexOf(0x0a);
    const part = newline < 0 ? buffer : buffer.subarray(0, newline);
    consumed += part.length;
    if (consumed > maxBytes) throw new EnvelopeError("Input exceeds the byte limit");
    chunks.push(part);
    if (newline >= 0) return Buffer.concat(chunks);
  }
  throw new EnvelopeError("Input ended before a line was received");
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new EnvelopeError("Reading input timed out"));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function parseEnvelope(line: Buffer, requiredFields: readonly string[]): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8")) as unknown;
  } catch {
    throw new EnvelopeError("Input is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new EnvelopeError("Input must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  if (record.schema !== ENVELOPE_SCHEMA) throw new EnvelopeError("Input has an unsupported schema marker");

  const allowed = new Set(["schema", ...requiredFields]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new EnvelopeError(`Input has an unknown field: ${key}`);
  }
  const values: Record<string, string> = {};
  for (const field of requiredFields) {
    const fieldValue = record[field];
    if (fieldValue === undefined) throw new EnvelopeError(`Input is missing field: ${field}`);
    if (typeof fieldValue !== "string" || fieldValue.length === 0 || /[\x00-\x1f\x7f]/.test(fieldValue)) {
      throw new EnvelopeError(`Field has an invalid value: ${field}`);
    }
    values[field] = fieldValue;
  }
  return values;
}
