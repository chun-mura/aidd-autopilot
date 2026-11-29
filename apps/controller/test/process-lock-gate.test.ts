import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { acquireAdvisoryGate } from "../src/process-lock.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

// The gate is the flock(2) helper for this platform (lockf on macOS, flock on Linux). Checking it directly
// shows that the platform helper really excludes a second holder and frees the lock on close.
it("holds the gate while the acquiring descriptor is open, and frees it on close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aidd-process-gate-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "tick.lock.acquire.lock");

  const first = await acquireAdvisoryGate(path);
  expect(first).toBeDefined();
  expect(await acquireAdvisoryGate(path)).toBeUndefined();

  await first?.close();
  const second = await acquireAdvisoryGate(path);
  expect(second).toBeDefined();
  await second?.close();
});
