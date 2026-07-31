import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rmdir,
  rm,
  stat,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  validateRunEvent,
  validateRunResult,
  type RunResult,
} from "@aidd-autopilot/contracts";

export interface ArtifactManifest {
  schema_version: 1;
  artifacts: Record<string, string>;
}

export class ArtifactStore {
  private finalized = false;

  constructor(readonly artifactDirectory: string) {}

  async assertOpen(): Promise<void> {
    if (this.finalized || await pathExists(this.path("result.json"))) {
      throw new Error("Run result is already finalized");
    }
    if (await pathExists(this.path(".result.lock"))) {
      throw new Error("Run result is already being finalized");
    }
  }

  async appendEvent(event: unknown): Promise<void> {
    await this.assertOpen();

    const validated = validateRunEvent(event);
    if (!validated.ok) {
      throw new Error(`Invalid run event: ${validated.errors.join("; ")}`);
    }

    await mkdir(this.artifactDirectory, { recursive: true });
    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;
    const file = await open(this.path("events.ndjson"), flags, 0o600);
    try {
      await file.writeFile(`${JSON.stringify(validated.value)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async writeManifest(): Promise<ArtifactManifest> {
    await mkdir(this.artifactDirectory, { recursive: true });
    const artifactPaths = await this.listArtifactPaths();
    const artifacts: Record<string, string> = {};

    for (const path of artifactPaths) {
      const relativePath = relative(this.artifactDirectory, path).split(sep).join("/");
      artifacts[relativePath] = createHash("sha256").update(await readFile(path)).digest("hex");
    }

    const manifest: ArtifactManifest = { schema_version: 1, artifacts };
    await this.atomicWrite("manifest.json", manifest, false);
    return manifest;
  }

  async writeResult(result: RunResult): Promise<void> {
    if (this.finalized) throw new Error("Run result is already finalized");

    const validated = validateRunResult(result);
    if (!validated.ok) {
      throw new Error(`Invalid run result: ${validated.errors.join("; ")}`);
    }

    await mkdir(this.artifactDirectory, { recursive: true });
    const lockPath = this.path(".result.lock");
    try {
      await mkdir(lockPath);
    } catch (error: unknown) {
      if (isExistingFile(error)) throw new Error("Run result is already being finalized");
      throw error;
    }

    try {
      if (await pathExists(this.path("result.json"))) {
        throw new Error("Run result already exists");
      }

      await this.atomicWrite("result.json", validated.value, true);
      this.finalized = true;
    } finally {
      await rmdir(lockPath);
    }
  }

  private async atomicWrite(fileName: string, value: unknown, refuseExisting: boolean): Promise<void> {
    const targetPath = this.path(fileName);
    const temporaryPath = this.path(`.${fileName}.${randomUUID()}.tmp`);
    await mkdir(this.artifactDirectory, { recursive: true });

    try {
      const file = await open(temporaryPath, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }

      if (refuseExisting && await pathExists(targetPath)) {
        throw new Error("Run result already exists");
      }
      await rename(temporaryPath, targetPath);
      await this.syncDirectory();
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  private async listArtifactPaths(): Promise<string[]> {
    const paths: string[] = [];
    await this.collectArtifactPaths(this.artifactDirectory, paths);
    return paths.sort();
  }

  private async collectArtifactPaths(directory: string, paths: string[]): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await this.collectArtifactPaths(path, paths);
      } else if (entry.isFile() && this.shouldInclude(path)) {
        paths.push(path);
      }
    }
  }

  private shouldInclude(path: string): boolean {
    const relativePath = relative(this.artifactDirectory, path).split(sep).join("/");
    if (relativePath === "manifest.json" || relativePath === "result.json") return false;
    return !relativePath.startsWith(".manifest.json.") && !relativePath.startsWith(".result.json.");
  }

  private path(fileName: string): string {
    return join(this.artifactDirectory, fileName);
  }

  private async syncDirectory(): Promise<void> {
    const directory = await open(this.artifactDirectory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error: unknown) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function isMissingFile(error: unknown): error is { code: "ENOENT" } {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isExistingFile(error: unknown): error is { code: "EEXIST" } {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}
