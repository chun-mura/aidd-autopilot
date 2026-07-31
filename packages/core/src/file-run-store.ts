import { chmod, mkdir, open, readFile, rename as nodeRename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RunRecord, RunStore } from "./run-record.js";

export interface FileRunStoreDependencies {
  rename?: (oldPath: string, newPath: string) => Promise<void>;
}

export class FileRunStore implements RunStore {
  private readonly rename: (oldPath: string, newPath: string) => Promise<void>;

  constructor(private readonly directory: string, dependencies: FileRunStoreDependencies = {}) {
    this.rename = dependencies.rename ?? nodeRename;
  }

  async load(runId: string): Promise<RunRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.recordPath(runId), "utf8")) as RunRecord;
    } catch (error: unknown) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async save(record: RunRecord): Promise<void> {
    const recordPath = this.recordPath(record.run_id);
    const temporaryPath = `${recordPath}.tmp`;
    await this.ensureDirectory();

    try {
      const file = await open(temporaryPath, "w", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(record)}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await this.rename(temporaryPath, recordPath);
      await this.syncDirectory();
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  private recordPath(runId: string): string {
    if (runId.includes("/") || runId.includes("\\")) {
      throw new Error("Run id must not contain path separators");
    }
    return join(this.directory, `${runId}.json`);
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
  }

  private async syncDirectory(): Promise<void> {
    const directory = await open(this.directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

function isMissingFile(error: unknown): error is { code: string } {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
