import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RUN_PROGRESS_FILE, readRunProgress, writeRunProgress } from "../src/index.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), "aidd-progress-"));
  temporaryDirectories.push(created);
  return created;
}

describe("run progress file", () => {
  it("round-trips the stage and its start, owner-only, and leaves no temporary file", async () => {
    const root = await directory();
    await writeRunProgress(root, { stage: "deps", started_at: "2026-11-30T10:00:00.000Z" });
    await writeRunProgress(root, { stage: "agent", started_at: "2026-11-30T10:05:00.000Z" });

    expect(await readRunProgress(root)).toEqual({ stage: "agent", started_at: "2026-11-30T10:05:00.000Z" });
    expect((await stat(join(root, RUN_PROGRESS_FILE))).mode & 0o777).toBe(0o600);
    expect(await readdir(root)).toEqual([RUN_PROGRESS_FILE]);
  });

  it("is undefined when the file is absent", async () => {
    expect(await readRunProgress(await directory())).toBeUndefined();
    expect(await readRunProgress(join(await directory(), "missing"))).toBeUndefined();
  });

  it("does not follow a symlink", async () => {
    const root = await directory();
    const elsewhere = join(root, "elsewhere.json");
    await writeFile(elsewhere, JSON.stringify({ schema_version: 1, stage: "agent", started_at: "2026-11-30T10:00:00.000Z" }));
    await symlink(elsewhere, join(root, RUN_PROGRESS_FILE));
    expect(await readRunProgress(root)).toBeUndefined();
  });

  it("is undefined for a directory, an oversized file, or invalid content", async () => {
    const root = await directory();
    const target = join(root, RUN_PROGRESS_FILE);
    await mkdir(target);
    expect(await readRunProgress(root)).toBeUndefined();
    await rm(target, { recursive: true });

    const valid = { schema_version: 1, stage: "agent", started_at: "2026-11-30T10:00:00.000Z" };
    const invalid: unknown[] = [
      "not json",
      `${JSON.stringify(valid)}${" ".repeat(600)}`,
      JSON.stringify([valid]),
      JSON.stringify({ ...valid, schema_version: 2 }),
      JSON.stringify({ ...valid, stage: "implement" }),
      JSON.stringify({ ...valid, stage: "__proto__" }),
      JSON.stringify({ ...valid, started_at: "yesterday" }),
      JSON.stringify({ ...valid, started_at: "2026-13-45T99:00:00Z" }),
      JSON.stringify({ ...valid, phase: "implement" }),
      JSON.stringify({ stage: "agent", started_at: valid.started_at }),
    ];
    for (const content of invalid) {
      await writeFile(target, content as string);
      expect(await readRunProgress(root), String(content)).toBeUndefined();
    }
  });
});
