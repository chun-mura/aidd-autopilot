import { spawn } from "node:child_process";
import { toolMarkupPattern } from "./phase-schemas.js";

/** What one harness verification command produced. The output is a sanitized, size-bounded tail. */
export interface VerificationCommandResult {
  /** null when the command ended on a signal, including the timeout kill. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputTail: string;
}

export interface VerificationCommandRunner {
  run(input: { command: string; cwd: string; timeoutMs: number }): Promise<VerificationCommandResult>;
}

/** Bytes of output kept for the fix phase, after sanitizing. */
export const OUTPUT_TAIL_BYTES = 8 * 1024;
/** Raw bytes kept while the command runs; escape sequences removed later shrink it below this. */
const RAW_TAIL_BYTES = 64 * 1024;
/** How long the output pipes may stay open after the command exited or was killed. */
const CLOSE_GRACE_MS = 2_000;

/**
 * Runs a declared verify command as `sh -c <command>` in the workspace, as the workflow identity, with the
 * workflow's own environment (the agent stage's allowlist; the model credential has already left it).
 * The command gets no stdin. On timeout, and after the command exits, its whole process group is killed so
 * that a background child cannot outlive it or hold its output open.
 */
export class ShellVerificationCommandRunner implements VerificationCommandRunner {
  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {}

  run(input: { command: string; cwd: string; timeoutMs: number }): Promise<VerificationCommandResult> {
    const startedAt = performance.now();
    return new Promise((resolveResult) => {
      const child = spawn("/bin/sh", ["-c", input.command], {
        cwd: input.cwd,
        env: { ...this.environment, CI: "true" },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      const tail = new TailBuffer(RAW_TAIL_BYTES);
      child.stdout.on("data", (chunk: Buffer) => tail.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => tail.push(chunk));
      let timedOut = false;
      let exitCode: number | null = null;
      let settled = false;
      let grace: NodeJS.Timeout | undefined;
      const killGroup = (): void => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      };
      // A descendant that left the group (setsid) can hold the output pipes open, and the group kill cannot
      // reach it. So `close` is awaited only for a short grace after the exit or the timeout kill.
      const startGrace = (): void => {
        grace ??= setTimeout(() => finish(), CLOSE_GRACE_MS);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
        startGrace();
      }, Math.max(1, input.timeoutMs));
      child.once("exit", (code) => {
        exitCode = code;
        killGroup();
        startGrace();
      });
      const finish = (spawnError?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (grace !== undefined) clearTimeout(grace);
        child.stdout.destroy();
        child.stderr.destroy();
        resolveResult({
          exitCode: spawnError === undefined && !timedOut ? exitCode : null,
          timedOut,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          outputTail: sanitizeOutputTail(spawnError === undefined ? tail.bytes() : Buffer.from(spawnError.message)),
        });
      };
      child.once("error", (error) => finish(error));
      child.once("close", () => finish());
    });
  }
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private length = 0;
  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.length - (this.chunks[0]?.length ?? 0) >= this.limit && this.chunks.length > 1) {
      this.length -= this.chunks.shift()!.length;
    }
  }

  bytes(): Buffer {
    const joined = Buffer.concat(this.chunks);
    return joined.length > this.limit ? joined.subarray(joined.length - this.limit) : joined;
  }
}

/**
 * Makes command output safe to quote in a prompt: escape sequences and control characters (except tab and
 * newline) and invisible formatting characters are removed, tool-call markup is defused, and only the last
 * OUTPUT_TAIL_BYTES are kept.
 */
export function sanitizeOutputTail(raw: Buffer): string {
  const text = raw.toString("utf8")
    // CSI and OSC escape sequences, then any other escape.
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    // Invisible characters that can hide or reorder text: zero-width, bidi controls, BOM, and Unicode tags.
    .replace(/[​-‏‪-‮⁠-⁩﻿\u{e0000}-\u{e007f}]/gu, "")
    .replace(new RegExp(toolMarkupPattern, "g"), (match) => match.replace("<", "&lt;"));
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= OUTPUT_TAIL_BYTES) return text;
  // Cutting may split a character; drop the replacement characters that leaves at the start.
  return bytes.subarray(bytes.length - OUTPUT_TAIL_BYTES).toString("utf8").replace(/^�+/, "");
}
