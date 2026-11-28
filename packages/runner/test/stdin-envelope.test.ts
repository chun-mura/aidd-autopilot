import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { EnvelopeError, readStdinEnvelope } from "../src/stdin-envelope.js";

const FAKE = "AIDD_FAKE_SECRET_7f3a9c1e";
const fields = ["token", "expires_at"] as const;
const options = { maxBytes: 4096, timeoutMs: 2000 };

function stdinOf(...chunks: string[]): Readable {
  return Readable.from(chunks.map((chunk) => Buffer.from(chunk, "utf8")));
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

const valid = (overrides: Record<string, unknown> = {}) => ({
  schema: "aidd-runner-secrets/v1",
  token: FAKE,
  expires_at: "2099-01-01T00:00:00Z",
  ...overrides,
});

describe("readStdinEnvelope", () => {
  it("returns the required fields from one JSON line", async () => {
    const values = await readStdinEnvelope(stdinOf(line(valid())), fields, options);

    expect(values).toEqual({ token: FAKE, expires_at: "2099-01-01T00:00:00Z" });
  });

  it("ignores bytes after the first newline", async () => {
    const values = await readStdinEnvelope(stdinOf(line(valid()), "not parsed at all"), fields, options);

    expect(values.token).toBe(FAKE);
  });

  it("assembles a line split across chunks", async () => {
    const text = line(valid());
    const middle = Math.floor(text.length / 2);

    const values = await readStdinEnvelope(stdinOf(text.slice(0, middle), text.slice(middle)), fields, options);

    expect(values.token).toBe(FAKE);
  });

  it("refuses input over the byte cap before the newline arrives", async () => {
    const oversized = `{"schema":"aidd-runner-secrets/v1","token":"${"a".repeat(2000)}"`;

    const error = await readStdinEnvelope(stdinOf(oversized), fields, { maxBytes: 512, timeoutMs: 2000 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(EnvelopeError);
    expect((error as EnvelopeError).message).toMatch(/byte limit/);
    expect((error as EnvelopeError).message).not.toContain("aaaa");
  });

  it("times out when no line arrives", async () => {
    const silent = new Readable({ read() {} });

    const error = await readStdinEnvelope(silent, fields, { maxBytes: 4096, timeoutMs: 20 }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(EnvelopeError);
    expect((error as EnvelopeError).message).toMatch(/timed out/);
  });

  it("refuses a stream that ends without a newline", async () => {
    await expect(readStdinEnvelope(stdinOf(`{"schema":"aidd-runner-secrets/v1"`), fields, options))
      .rejects.toThrow(/before a line/);
  });

  it("refuses malformed JSON without echoing the input", async () => {
    const malformed = `{"schema":"aidd-runner-secrets/v1","token":"${FAKE}",\n`;

    const error = await readStdinEnvelope(stdinOf(malformed), fields, options).catch((caught: unknown) => caught);

    expect((error as EnvelopeError).message).toMatch(/not valid JSON/);
    expect(String((error as Error).message)).not.toContain(FAKE);
  });

  it("refuses a wrong schema marker", async () => {
    await expect(readStdinEnvelope(stdinOf(line(valid({ schema: "aidd-runner-secrets/v2" }))), fields, options))
      .rejects.toThrow(/schema/);
  });

  it("refuses a missing required field, naming only the field", async () => {
    const withoutExpiry = { schema: "aidd-runner-secrets/v1", token: FAKE };

    const error = await readStdinEnvelope(stdinOf(line(withoutExpiry)), fields, options).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain("expires_at");
    expect((error as Error).message).not.toContain(FAKE);
  });

  it("refuses unknown fields", async () => {
    await expect(readStdinEnvelope(stdinOf(line(valid({ extra: "y" }))), fields, options)).rejects.toThrow(/extra/);
  });

  it("refuses a non-string or empty value without echoing it", async () => {
    const nested = await readStdinEnvelope(stdinOf(line(valid({ token: { nested: FAKE } }))), fields, options)
      .catch((caught: unknown) => caught);
    const empty = await readStdinEnvelope(stdinOf(line(valid({ token: "" }))), fields, options)
      .catch((caught: unknown) => caught);

    expect((nested as Error).message).toContain("token");
    expect((nested as Error).message).not.toContain(FAKE);
    expect((empty as Error).message).toContain("token");
  });

  it("refuses a value containing a control character, without echoing it", async () => {
    const error = await readStdinEnvelope(stdinOf(line(valid({ token: `${FAKE}\u0001` }))), fields, options)
      .catch((caught: unknown) => caught);

    expect((error as Error).message).toContain("token");
    expect((error as Error).message).not.toContain(FAKE);
  });
});
