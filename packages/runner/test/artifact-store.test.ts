import { link, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/index.js";
import { createRunnerArtifactSession } from "../src/artifact-store.js";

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

  it("does not append while the finalization lock is held", async () => {
    const directory = await makeTemporaryDirectory();
    await mkdir(join(directory, ".result.lock"));
    const store = new ArtifactStore(directory);

    await expect(store.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_started",
      occurred_at: "2026-08-01T00:00:00.000Z",
    })).rejects.toThrow("being finalized");
    await expect(readFile(join(directory, "events.ndjson"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not append events after an immutable result exists", async () => {
    const directory = await makeTemporaryDirectory();
    await writeFile(join(directory, "result.json"), "immutable result\n");
    const reopenedStore = new ArtifactStore(directory);

    await expect(reopenedStore.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_completed",
      occurred_at: "2026-08-01T00:00:00.000Z",
    })).rejects.toThrow("already finalized");
    await expect(readFile(join(directory, "events.ndjson"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not follow a symlink artifact root", async () => {
    const realDirectory = await makeTemporaryDirectory();
    const linkParent = await makeTemporaryDirectory();
    const linkedDirectory = join(linkParent, "artifacts");
    await symlink(realDirectory, linkedDirectory);
    const store = new ArtifactStore(linkedDirectory);

    await expect(store.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_started",
      occurred_at: "2026-08-01T00:00:00.000Z",
    })).rejects.toThrow("symbolic link");
    await expect(readFile(join(realDirectory, "events.ndjson"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a parent symlink that changes after root validation", async () => {
    const firstParent = await makeTemporaryDirectory();
    const secondParent = await makeTemporaryDirectory();
    const linkContainer = await makeTemporaryDirectory();
    const firstRoot = join(firstParent, "artifacts");
    const secondRoot = join(secondParent, "artifacts");
    await mkdir(firstRoot);
    await mkdir(secondRoot);
    const parentLink = join(linkContainer, "current");
    await symlink(firstParent, parentLink);
    const store = new ArtifactStore(join(parentLink, "artifacts"));
    await store.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_started",
      occurred_at: "2026-08-01T00:00:00.000Z",
    });
    await rename(parentLink, join(linkContainer, "previous"));
    await symlink(secondParent, parentLink);

    await expect(store.appendEvent({
      schema_version: 1,
      run_id: "run-1",
      type: "phase_completed",
      occurred_at: "2026-08-01T00:00:01.000Z",
    })).rejects.toThrow("changed during execution");
    await expect(readFile(join(secondRoot, "events.ndjson"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses a kernel no-clobber publish when result appears at publication time", async () => {
    const directory = await makeTemporaryDirectory();
    const existingResult = "attacker-owned result\n";
    const existingManifest = "attacker-owned manifest\n";
    await writeFile(join(directory, "manifest.json"), existingManifest);
    const session = await createRunnerArtifactSession(directory, {
      link: async (temporaryPath, targetPath) => {
        if (basename(targetPath) === "result.json") {
          await writeFile(targetPath, existingResult, { flag: "wx" });
        }
        await link(temporaryPath, targetPath);
      },
    });

    await expect(session.finalize({
      schema_version: 1,
      run_id: "run-1",
      status: "succeeded",
      finished_at: "2026-08-01T00:00:00.000Z",
      artifacts: {},
    })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(join(directory, "result.json"), "utf8")).toBe(existingResult);
    expect(await readFile(join(directory, "manifest.json"), "utf8")).toBe(existingManifest);
  });
});

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-store-"));
  temporaryDirectories.push(directory);
  return directory;
}
