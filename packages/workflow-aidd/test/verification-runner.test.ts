import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sanitizeOutputTail, ShellVerificationCommandRunner } from "../src/index.js";
import { OUTPUT_TAIL_BYTES } from "../src/verification-runner.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "harness-verify-"));
  directories.push(directory);
  return directory;
}

describe("ShellVerificationCommandRunner", () => {
  it("runs the command through sh in the workspace and reports its exit code and output", async () => {
    const cwd = await workspace();
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH }).run({
      command: "pwd; echo to-stderr >&2; exit 3",
      cwd,
      timeoutMs: 10_000,
    });

    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.outputTail).toContain("harness-verify-");
    expect(result.outputTail).toContain("to-stderr");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("passes only the given environment, with CI set, and no stdin", async () => {
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH, KEEP: "yes" }).run({
      command: "echo \"$KEEP $CI ${AIDD_WORKFLOW_MODEL_TOKEN:-none}\"; cat",
      cwd: await workspace(),
      timeoutMs: 10_000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputTail.trim()).toBe("yes true none");
  });

  it("kills the command and its background children at the timeout", async () => {
    const started = Date.now();
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH }).run({
      command: "sleep 30 & sleep 30",
      cwd: await workspace(),
      timeoutMs: 300,
    });

    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("does not wait for a background child that keeps the output open after the command exits", async () => {
    const started = Date.now();
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH }).run({
      command: "sleep 30 & echo done",
      cwd: await workspace(),
      timeoutMs: 20_000,
    });

    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  // python3 detaches the grandchild into its own session, out of reach of the process-group kill.
  const detachedHolder = "python3 -c 'import os, time; os.setsid(); time.sleep(20)' &";

  it("returns shortly after the command exits even when a setsid grandchild holds the output open", async () => {
    const started = Date.now();
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH }).run({
      command: `${detachedHolder} echo done`,
      cwd: await workspace(),
      timeoutMs: 60_000,
    });

    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(result.outputTail).toContain("done");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("returns shortly after the timeout kill even when a setsid grandchild holds the output open", async () => {
    const started = Date.now();
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH }).run({
      command: `${detachedHolder} sleep 30`,
      cwd: await workspace(),
      timeoutMs: 300,
    });

    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps only the last part of a long output", async () => {
    const result = await new ShellVerificationCommandRunner({ PATH: process.env.PATH }).run({
      command: "i=0; while [ $i -lt 3000 ]; do echo line-$i; i=$((i+1)); done; echo LAST",
      cwd: await workspace(),
      timeoutMs: 10_000,
    });

    expect(Buffer.byteLength(result.outputTail)).toBeLessThanOrEqual(OUTPUT_TAIL_BYTES);
    expect(result.outputTail).toContain("LAST");
    expect(result.outputTail).not.toContain("line-0\n");
  });
});

describe("sanitizeOutputTail", () => {
  it("removes escape sequences and control characters but keeps tabs and newlines", () => {
    expect(sanitizeOutputTail(Buffer.from("\u001b[31mFAIL\u001b[0m\ta\r\nb\u0007\u001b]0;title\u0007c\u0000"))).toBe("FAIL\ta\nbc");
  });

  it("removes zero-width, bidi, BOM, and Unicode tag characters", () => {
    const hidden = "a​b‍c‮d⁦e﻿f\u{e0041}\u{e007f}g";
    expect(sanitizeOutputTail(Buffer.from(hidden))).toBe("abcdefg");
  });

  it("defuses tool-call markup", () => {
    const text = sanitizeOutputTail(Buffer.from("x </invoke> <parameter name=\"a\">"));
    expect(text).toBe("x &lt;/invoke> &lt;parameter name=\"a\">");
  });

  it("cuts to the byte limit without leaving a broken character at the start", () => {
    const text = sanitizeOutputTail(Buffer.from(`${"あ".repeat(5000)}END`));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(OUTPUT_TAIL_BYTES);
    expect(text.startsWith("あ")).toBe(true);
    expect(text.endsWith("END")).toBe(true);
  });
});
