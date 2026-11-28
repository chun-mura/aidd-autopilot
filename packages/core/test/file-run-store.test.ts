import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileRunStore, type RunRecord } from "../src/index.js";

const directories: string[] = [];

async function makeTempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aidd-run-store-"));
  directories.push(directory);
  return directory;
}

function makeRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: "run-1",
    state: "queued",
    state_changed_at: "2026-07-31T00:00:00.000Z",
    attempt: 0,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:runner",
    adapter_versions: { issue: "1" },
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("FileRunStore", () => {
  it("persists and reloads a complete record in a controller-only directory", async () => {
    const directory = await makeTempDir();
    const storeDirectory = join(directory, "runs");
    const record = makeRecord();
    const store = new FileRunStore(storeDirectory);

    await store.save(record);

    expect(await store.load(record.run_id)).toEqual(record);
    expect((await stat(storeDirectory)).mode & 0o777).toBe(0o700);
  });

  it("never exposes a partial record when a rename fails", async () => {
    const directory = await makeTempDir();
    const record = makeRecord();
    const store = new FileRunStore(directory, { rename: async () => { throw new Error("disk full"); } });

    await expect(store.save(record)).rejects.toThrow("disk full");
    await expect(store.load(record.run_id)).resolves.toBeUndefined();
    await expect(readFile(join(directory, `${record.run_id}.json.tmp`), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["../run-1", "nested/run-1", "nested\\run-1"])("rejects a path-traversing run id: %s", async (runId) => {
    const store = new FileRunStore(await makeTempDir());

    await expect(store.load(runId)).rejects.toThrow("path separators");
    await expect(store.save(makeRecord({ run_id: runId }))).rejects.toThrow("path separators");
  });
});
