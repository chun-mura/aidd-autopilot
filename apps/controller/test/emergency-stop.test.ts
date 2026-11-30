import { mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRecord } from "@aidd-autopilot/core";
import {
  clearEmergencyStop,
  readEmergencyStop,
  resumeController,
  stopRuns,
  writeEmergencyStop,
} from "../src/emergency-stop.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function dataDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-emergency-stop-")));
  temporaryDirectories.push(directory);
  return directory;
}

function record(runId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: runId,
    state: "succeeded",
    state_changed_at: "2026-11-28T00:00:00.000Z",
    attempt: 0,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:runner",
    adapter_versions: {},
    runner_cleanup_completed: true,
    ...overrides,
  };
}

describe("emergency stop marker", () => {
  it("writes an owner-only marker with the reason and time, and keeps the first reason on a repeat", async () => {
    const directory = await dataDirectory();

    const first = await writeEmergencyStop(directory, "suspected token leak", new Date("2026-11-28T01:00:00.000Z"));
    const second = await writeEmergencyStop(directory, "different reason", new Date("2026-11-28T02:00:00.000Z"));

    expect(first).toEqual({ id: expect.any(String), reason: "suspected token leak", stopped_at: "2026-11-28T01:00:00.000Z" });
    expect(second).toEqual(first);
    expect(await readEmergencyStop(directory)).toEqual(first);
    expect((await stat(join(directory, "emergency-stop.json"))).mode & 0o777).toBe(0o600);
    expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reports no stop when the marker is absent, and fails closed when it is unreadable", async () => {
    const directory = await dataDirectory();
    expect(await readEmergencyStop(directory)).toBeUndefined();

    await writeFile(join(directory, "emergency-stop.json"), "{not json", { mode: 0o600 });
    await expect(readEmergencyStop(directory)).rejects.toThrow("Emergency stop marker is unreadable");
  });

  it("clears the marker", async () => {
    const directory = await dataDirectory();
    await writeEmergencyStop(directory, "x", new Date());

    await clearEmergencyStop(directory);

    expect(await readEmergencyStop(directory)).toBeUndefined();
  });
});

describe("stopRuns", () => {
  it("stops every run that is not finished or not yet cleaned, and leaves finished runs alone", async () => {
    const stopped: Array<[string, string]> = [];
    const controller = { stopRun: async (runId: string, reason: string) => { stopped.push([runId, reason]); } };

    const failures = await stopRuns(controller, [
      record("done"),
      record("dispatched", { state: "queued", runner_cleanup_completed: false }),
      record("live", { state: "collecting", runner_cleanup_completed: false }),
      record("waiting", { state: "retry_wait", runner_cleanup_completed: true }),
      record("blocked-uncleaned", { state: "blocked", runner_cleanup_completed: false }),
      record("pending", { state: "blocked", pending_notice: { kind: "blocked", code: "reconcile_failed", message: "x" } }),
    ], "Emergency stop: test");

    expect(failures).toEqual([]);
    expect(stopped.map(([runId]) => runId)).toEqual(["dispatched", "live", "waiting", "blocked-uncleaned", "pending"]);
    expect(new Set(stopped.map(([, reason]) => reason))).toEqual(new Set(["Emergency stop: test"]));
  });

  it("keeps going after one run fails and returns that failure", async () => {
    const controller = {
      stopRun: async (runId: string) => {
        if (runId === "first") throw new Error("cleanup failed");
      },
    };

    const failures = await stopRuns(controller, [
      record("first", { state: "running", runner_cleanup_completed: false }),
      record("second", { state: "running", runner_cleanup_completed: false }),
    ], "Emergency stop: test");

    expect(failures.map((failure) => failure.run_id)).toEqual(["first"]);
  });
});

describe("resumeController", () => {
  it("removes the marker when every run is finished and no labeled resource remains", async () => {
    const directory = await dataDirectory();
    await writeEmergencyStop(directory, "x", new Date());

    await resumeController({
      dataDirectory: directory,
      records: [record("done")],
      countLabeledResources: async () => 0,
    });

    expect(await readEmergencyStop(directory)).toBeUndefined();
  });

  it("refuses while a run is not terminal, and keeps the marker", async () => {
    const directory = await dataDirectory();
    await writeEmergencyStop(directory, "x", new Date());

    await expect(resumeController({
      dataDirectory: directory,
      records: [record("live", { state: "running", runner_cleanup_completed: false })],
      countLabeledResources: async () => 0,
    })).rejects.toThrow("live");
    expect(await readEmergencyStop(directory)).toBeDefined();
  });

  it("refuses while a labeled Docker resource remains, and keeps the marker", async () => {
    const directory = await dataDirectory();
    await writeEmergencyStop(directory, "x", new Date());

    await expect(resumeController({
      dataDirectory: directory,
      records: [record("done")],
      countLabeledResources: async () => 2,
    })).rejects.toThrow("2 labeled run resource");
    expect(await readEmergencyStop(directory)).toBeDefined();
  });

  it("does not delete a marker that a new stop wrote while resume was checking", async () => {
    const directory = await dataDirectory();
    await writeEmergencyStop(directory, "first", new Date("2026-11-28T01:00:00.000Z"));

    await expect(resumeController({
      dataDirectory: directory,
      records: [record("done")],
      countLabeledResources: async () => {
        // The stop that resume validated is replaced by a new one before resume removes it.
        await clearEmergencyStop(directory);
        await writeEmergencyStop(directory, "second", new Date("2026-11-28T02:00:00.000Z"));
        return 0;
      },
    })).rejects.toThrow("changed during resume");
    expect(await readEmergencyStop(directory)).toMatchObject({ reason: "second" });
  });

  it("does not delete a marker that a new stop wrote after resume validated the old one", async () => {
    const directory = await dataDirectory();
    await writeEmergencyStop(directory, "first", new Date("2026-11-28T01:00:00.000Z"));

    await expect(resumeController({
      dataDirectory: directory,
      records: [record("done")],
      countLabeledResources: async () => 0,
      // Between resume's last check and its removal, a stop replaces the marker that resume validated.
      hooks: {
        beforeRemoval: async () => {
          await clearEmergencyStop(directory);
          await writeEmergencyStop(directory, "second", new Date("2026-11-28T02:00:00.000Z"));
        },
      },
    })).rejects.toThrow("changed during resume");
    expect(await readEmergencyStop(directory)).toMatchObject({ reason: "second" });
    expect((await readdir(directory)).filter((name) => name.includes(".resume."))).toEqual([]);
  });

  it("does nothing when no stop is active", async () => {
    const directory = await dataDirectory();
    await resumeController({ dataDirectory: directory, records: [], countLabeledResources: async () => 0 });
    expect(await readEmergencyStop(directory)).toBeUndefined();
  });
});
