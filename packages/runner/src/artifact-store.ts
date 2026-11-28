import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  link as nodeLink,
  mkdir,
  open,
  readdir,
  realpath,
  rmdir,
  rm,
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

export interface ArtifactEventWriter {
  appendEvent(event: unknown): Promise<void>;
}

interface RootIdentity {
  canonicalPath: string;
  device: number;
  inode: number;
}

interface RunnerArtifactSession {
  eventWriter: ArtifactEventWriter;
  finalize(result: RunResult): Promise<ArtifactFinalization>;
}

interface ArtifactFinalization {
  manifest: ArtifactManifest;
  result: RunResult;
}

interface ArtifactCoordinatorDependencies {
  link?: (existingPath: string, newPath: string) => Promise<void>;
}

/** Public workflow-facing capability. Result finalization is deliberately absent. */
export class ArtifactStore implements ArtifactEventWriter {
  readonly #coordinator: ArtifactCoordinator;

  constructor(readonly artifactDirectory: string) {
    this.#coordinator = new ArtifactCoordinator(artifactDirectory);
  }

  appendEvent(event: unknown): Promise<void> {
    return this.#coordinator.appendEvent(event);
  }
}

/** Internal factory used by Runner; it is intentionally not re-exported by the package. */
export async function createRunnerArtifactSession(
  artifactDirectory: string,
  dependencies: ArtifactCoordinatorDependencies = {},
): Promise<RunnerArtifactSession> {
  const coordinator = new ArtifactCoordinator(artifactDirectory, dependencies);
  await coordinator.assertOpen();
  return {
    eventWriter: Object.freeze({
      appendEvent: (event: unknown) => coordinator.appendEvent(event),
    }),
    finalize: (result: RunResult) => coordinator.finalize(result),
  };
}

class ArtifactCoordinator {
  private finalized = false;
  private rootIdentityPromise: Promise<RootIdentity> | undefined;
  private operationTail: Promise<void> = Promise.resolve();

  private readonly link: (existingPath: string, newPath: string) => Promise<void>;

  constructor(
    private readonly declaredRoot: string,
    dependencies: ArtifactCoordinatorDependencies = {},
  ) {
    this.link = dependencies.link ?? nodeLink;
  }

  async assertOpen(): Promise<void> {
    const root = await this.verifiedRoot();
    if (this.finalized || await pathExists(join(root, "result.json"))) {
      throw new Error("Run result is already finalized");
    }
    if (await pathExists(join(root, ".result.lock"))) {
      throw new Error("Run result is already being finalized");
    }
  }

  async appendEvent(event: unknown): Promise<void> {
    const validated = validateRunEvent(event);
    if (!validated.ok) {
      throw new Error(`Invalid run event: ${validated.errors.join("; ")}`);
    }

    await this.serialize(async () => {
      if (this.finalized) throw new Error("Run result is already finalized");
      const root = await this.acquireLock();
      try {
        if (await pathExists(join(root, "result.json"))) {
          throw new Error("Run result is already finalized");
        }

        const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;
        const file = await open(join(root, "events.ndjson"), flags, 0o600);
        try {
          await file.writeFile(`${JSON.stringify(validated.value)}\n`, "utf8");
          await file.sync();
        } finally {
          await file.close();
        }
      } finally {
        await this.releaseLock(root);
      }
    });
  }

  async finalize(result: RunResult): Promise<ArtifactFinalization> {
    const validated = validateRunResult(result);
    if (!validated.ok) {
      throw new Error(`Invalid run result: ${validated.errors.join("; ")}`);
    }

    return this.serialize(async () => {
      if (this.finalized) throw new Error("Run result is already finalized");
      const root = await this.acquireLock();
      try {
        if (await pathExists(join(root, "result.json"))) {
          throw new Error("Run result already exists");
        }

        // Every finalized run carries an events file, even when the workflow emitted no event.
        await this.ensureEventsFile(root);
        const manifest = await this.buildManifest(root);
        const manifestContents = serializeJson(manifest);
        const manifestSha256 = createHash("sha256").update(manifestContents).digest("hex");
        const manifestFile = `manifest.${manifestSha256}.json`;
        await this.publishContentAddressed(root, manifestFile, manifestContents);

        const finalizedResult: RunResult = {
          ...validated.value,
          manifest: { file: manifestFile, sha256: manifestSha256 },
        };
        await this.atomicWrite(root, "result.json", serializeJson(finalizedResult));
        this.finalized = true;
        return { manifest, result: finalizedResult };
      } finally {
        await this.releaseLock(root);
      }
    });
  }

  private async ensureEventsFile(root: string): Promise<void> {
    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;
    const file = await open(join(root, "events.ndjson"), flags, 0o600);
    await file.close();
  }

  private async acquireLock(): Promise<string> {
    const root = await this.verifiedRoot();
    try {
      await mkdir(join(root, ".result.lock"));
    } catch (error: unknown) {
      if (isExistingFile(error)) throw new Error("Run result is already being finalized");
      throw error;
    }
    try {
      await this.verifiedRoot();
      return root;
    } catch (error) {
      await rmdir(join(root, ".result.lock"));
      throw error;
    }
  }

  private async releaseLock(root: string): Promise<void> {
    await rmdir(join(root, ".result.lock"));
  }

  private async buildManifest(root: string): Promise<ArtifactManifest> {
    const artifactPaths = await this.listArtifactPaths(root);
    const artifacts: Record<string, string> = {};

    for (const path of artifactPaths) {
      const relativePath = relative(root, path).split(sep).join("/");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        artifacts[relativePath] = createHash("sha256").update(await file.readFile()).digest("hex");
      } finally {
        await file.close();
      }
    }

    return { schema_version: 1, artifacts };
  }

  private async atomicWrite(
    root: string,
    fileName: string,
    contents: string,
  ): Promise<void> {
    const targetPath = join(root, fileName);
    const temporaryPath = join(root, `.${fileName}.${randomUUID()}.tmp`);

    try {
      const file = await open(temporaryPath, "wx", 0o600);
      try {
        await file.writeFile(contents, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }

      await this.link(temporaryPath, targetPath);
      await rm(temporaryPath);
      await this.syncDirectory(root);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  private async publishContentAddressed(root: string, fileName: string, contents: string): Promise<void> {
    try {
      await this.atomicWrite(root, fileName, contents);
    } catch (error: unknown) {
      if (!isExistingFile(error)) throw error;
      const file = await open(join(root, fileName), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!(await file.readFile()).equals(Buffer.from(contents))) throw error;
      } finally {
        await file.close();
      }
    }
  }

  private async listArtifactPaths(root: string): Promise<string[]> {
    const paths: string[] = [];
    await this.collectArtifactPaths(root, root, paths);
    return paths.sort();
  }

  private async collectArtifactPaths(root: string, directory: string, paths: string[]): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".result.lock") await this.collectArtifactPaths(root, path, paths);
      } else if (entry.isFile() && this.shouldInclude(root, path)) {
        paths.push(path);
      }
    }
  }

  private shouldInclude(root: string, path: string): boolean {
    const relativePath = relative(root, path).split(sep).join("/");
    if (relativePath === "manifest.json" || relativePath === "result.json") return false;
    if (/^manifest\.[0-9a-f]{64}\.json$/.test(relativePath)) return false;
    return !relativePath.startsWith(".manifest.") && !relativePath.startsWith(".result.json.");
  }

  private async verifiedRoot(): Promise<string> {
    const identity = await this.rootIdentity();
    const declared = await lstat(this.declaredRoot);
    if (declared.isSymbolicLink()) throw new Error("Artifact root must not be a symbolic link");
    if (!declared.isDirectory()) throw new Error("Artifact root must be a directory");
    if (await realpath(this.declaredRoot) !== identity.canonicalPath) {
      throw new Error("Artifact root changed during execution");
    }
    const current = await lstat(identity.canonicalPath);
    if (
      current.isSymbolicLink()
      || !current.isDirectory()
      || current.dev !== identity.device
      || current.ino !== identity.inode
    ) {
      throw new Error("Artifact root changed during execution");
    }
    return identity.canonicalPath;
  }

  private rootIdentity(): Promise<RootIdentity> {
    this.rootIdentityPromise ??= inspectRoot(this.declaredRoot);
    return this.rootIdentityPromise;
  }

  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.operationTail;
    let release = (): void => undefined;
    this.operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async syncDirectory(root: string): Promise<void> {
    const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

function serializeJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

async function inspectRoot(declaredRoot: string): Promise<RootIdentity> {
  const declared = await lstat(declaredRoot);
  if (declared.isSymbolicLink()) throw new Error("Artifact root must not be a symbolic link");
  if (!declared.isDirectory()) throw new Error("Artifact root must be a directory");
  const canonicalPath = await realpath(declaredRoot);
  const canonical = await lstat(canonicalPath);
  if (canonical.isSymbolicLink() || !canonical.isDirectory()) {
    throw new Error("Artifact root must be a directory");
  }
  return { canonicalPath, device: canonical.dev, inode: canonical.ino };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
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
