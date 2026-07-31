import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunResult } from "@aidd-autopilot/contracts";
import { ArtifactStore } from "../src/index.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("ArtifactStore", () => {
  it("rejects an invalid event without appending it", async () => {
    const directory = await makeTemporaryDirectory();
    const store = new ArtifactStore(directory);

    await expect(store.appendEvent({ type: "made_up" })).rejects.toThrow("Invalid run event");
    await expect(readFile(join(directory, "events.ndjson"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not follow an events symlink outside the artifact directory", async () => {
    const directory = await makeTemporaryDirectory();
    const outsideDirectory = await makeTemporaryDirectory();
    const outsidePath = join(outsideDirectory, "outside.ndjson");
    await writeFile(outsidePath, "original\n");
    await symlink(outsidePath, join(directory, "events.ndjson"));
    const store = new ArtifactStore(directory);

    await expect(store.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_started",
      occurred_at: "2026-08-01T00:00:00.000Z",
    })).rejects.toBeDefined();
    expect(await readFile(outsidePath, "utf8")).toBe("original\n");
  });

  it("never overwrites an existing immutable result", async () => {
    const directory = await makeTemporaryDirectory();
    const original = `${JSON.stringify(result("succeeded"))}\n`;
    await writeFile(join(directory, "result.json"), original);
    const store = new ArtifactStore(directory);

    await expect(store.writeResult(result("blocked"))).rejects.toThrow("already exists");
    expect(await readFile(join(directory, "result.json"), "utf8")).toBe(original);
  });

  it("permits result finalization exactly once", async () => {
    const directory = await makeTemporaryDirectory();
    const store = new ArtifactStore(directory);

    await store.writeResult(result("succeeded"));

    await expect(store.writeResult(result("blocked"))).rejects.toThrow("already finalized");
    expect(JSON.parse(await readFile(join(directory, "result.json"), "utf8"))).toMatchObject({ status: "succeeded" });
  });

  it("does not finalize while another writer holds the finalization lock", async () => {
    const directory = await makeTemporaryDirectory();
    await mkdir(join(directory, ".result.lock"));
    const store = new ArtifactStore(directory);

    await expect(store.writeResult(result("succeeded"))).rejects.toThrow("being finalized");
    await expect(readFile(join(directory, "result.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not append events after an immutable result exists", async () => {
    const directory = await makeTemporaryDirectory();
    await new ArtifactStore(directory).writeResult(result("succeeded"));
    const reopenedStore = new ArtifactStore(directory);

    await expect(reopenedStore.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_completed",
      occurred_at: "2026-08-01T00:00:00.000Z",
    })).rejects.toThrow("already finalized");
    await expect(readFile(join(directory, "events.ndjson"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes SHA-256 digests for artifacts present before finalization", async () => {
    const directory = await makeTemporaryDirectory();
    const contents = "workflow evidence\n";
    await writeFile(join(directory, "evidence.txt"), contents);
    const store = new ArtifactStore(directory);

    await store.writeManifest();

    const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
      schema_version: number;
      artifacts: Record<string, string>;
    };
    expect(manifest.schema_version).toBe(1);
    expect(manifest.artifacts["evidence.txt"]).toBe(createHash("sha256").update(contents).digest("hex"));
    expect(manifest.artifacts).not.toHaveProperty("manifest.json");
    expect(manifest.artifacts).not.toHaveProperty("result.json");
  });
});

function result(status: "succeeded" | "blocked"): RunResult {
  return {
    schema_version: 1,
    run_id: "run-1",
    status,
    finished_at: "2026-08-01T00:00:00.000Z",
    artifacts: {},
  };
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-store-"));
  temporaryDirectories.push(directory);
  return directory;
}
