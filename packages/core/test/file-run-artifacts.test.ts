import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_RUN_ARTIFACT_LIMITS, FileRunArtifacts, readVerifiedRunArtifact } from "../src/file-run-artifacts.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("FileRunArtifacts", () => {
  it("requires a content-addressed manifest before returning a result", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root);
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeFile(join(root, "run-1", "result.json"), `${JSON.stringify(result())}\n`, { mode: 0o400 });

    await expect(artifacts.readResult("run-1")).rejects.toThrow("manifest");
  });

  it("rejects an artifact whose bytes no longer match the immutable manifest", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root);
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeBundle(join(root, "run-1"));
    await chmod(join(root, "run-1", "events.ndjson"), 0o600);
    await writeFile(join(root, "run-1", "events.ndjson"), "tampered\n");
    await chmod(join(root, "run-1", "events.ndjson"), 0o400);

    await expect(artifacts.readResult("run-1")).rejects.toThrow("digest");
  });

  it("returns a result only after every manifest digest is verified", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root);
    await artifacts.writeRequest(request(join(root, "run-1")));
    const expected = await writeBundle(join(root, "run-1"));

    await expect(artifacts.readResult("run-1")).resolves.toEqual(expected);
    expect(JSON.parse(await readFile(join(root, "run-1", expected.manifest!.file), "utf8"))).toMatchObject({ schema_version: 1 });
  });

  it("refuses a result.json larger than the result byte cap before parsing it", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root, { maxResultBytes: 64 });
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeBundle(join(root, "run-1"));

    await expect(artifacts.readResult("run-1")).rejects.toThrow("too large");
  });

  it("refuses an artifact larger than the per-file cap", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root, { maxArtifactBytes: 3 });
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeBundle(join(root, "run-1"));

    await expect(artifacts.readResult("run-1")).rejects.toThrow("too large");
  });

  it("refuses more artifacts than the count cap", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root, { maxArtifactCount: 0 });
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeBundle(join(root, "run-1"));

    await expect(artifacts.readResult("run-1")).rejects.toThrow("too many");
  });

  it("refuses artifacts whose combined size exceeds the total cap", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root, { maxTotalBytes: 3 });
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeBundle(join(root, "run-1"));

    await expect(artifacts.readResult("run-1")).rejects.toThrow("total");
  });

  it("refuses an artifact that is a symlink, even when its target has the right bytes", async () => {
    const root = await temporaryRoot();
    const artifacts = new FileRunArtifacts(root);
    await artifacts.writeRequest(request(join(root, "run-1")));
    await writeBundle(join(root, "run-1"));
    const outside = join(root, "outside.ndjson");
    await writeFile(outside, "event\n");
    await chmod(join(root, "run-1", "events.ndjson"), 0o600);
    await rm(join(root, "run-1", "events.ndjson"));
    await symlink(outside, join(root, "run-1", "events.ndjson"));

    await expect(artifacts.readResult("run-1")).rejects.toThrow();
  });

  it("keeps the default limits when none are given", () => {
    expect(DEFAULT_RUN_ARTIFACT_LIMITS.maxResultBytes).toBeGreaterThan(0);
    expect(DEFAULT_RUN_ARTIFACT_LIMITS.maxArtifactCount).toBeGreaterThan(0);
  });
});

describe("readVerifiedRunArtifact", () => {
  it("returns the bytes of a manifested artifact from the same verified read", async () => {
    const root = await temporaryRoot();
    const directory = join(root, "run-1");
    await new FileRunArtifacts(root).writeRequest(request(directory));
    await writeBundle(directory);

    const bytes = await readVerifiedRunArtifact(directory, "run-1", "events.ndjson");

    expect(bytes?.toString("utf8")).toBe("event\n");
  });

  it("returns undefined for a name the manifest does not list", async () => {
    const root = await temporaryRoot();
    const directory = join(root, "run-1");
    await new FileRunArtifacts(root).writeRequest(request(directory));
    await writeBundle(directory);

    await expect(readVerifiedRunArtifact(directory, "run-1", "missing.ndjson")).resolves.toBeUndefined();
  });

  it("refuses a directory whose artifact no longer matches the manifest", async () => {
    const root = await temporaryRoot();
    const directory = join(root, "run-1");
    await new FileRunArtifacts(root).writeRequest(request(directory));
    await writeBundle(directory);
    await chmod(join(directory, "events.ndjson"), 0o600);
    await writeFile(join(directory, "events.ndjson"), "tampered\n");

    await expect(readVerifiedRunArtifact(directory, "run-1", "events.ndjson")).rejects.toThrow("digest");
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "aidd-file-artifacts-"));
  roots.push(root);
  return root;
}

function request(artifactDirectory: string) {
  return {
    schema_version: 1 as const,
    run_id: "run-1",
    task: { provider: "github", repository: "o/r", issue_number: 1 },
    issue_context: { title: "T", body: "B", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 },
    workspace: { branch: "aidd/1", artifact_dir: artifactDirectory },
  };
}

function result() {
  return {
    schema_version: 1 as const,
    run_id: "run-1",
    status: "succeeded" as const,
    finished_at: "2026-08-02T00:00:00.000Z",
    artifacts: { branch: "aidd/1", pr_title: "T", pr_body: "B" },
  };
}

async function writeBundle(directory: string) {
  await mkdir(directory, { recursive: true });
  const events = "event\n";
  await writeFile(join(directory, "events.ndjson"), events, { mode: 0o400 });
  const manifestContents = `${JSON.stringify({
    schema_version: 1,
    artifacts: { "events.ndjson": createHash("sha256").update(events).digest("hex") },
  })}\n`;
  const sha256 = createHash("sha256").update(manifestContents).digest("hex");
  const file = `manifest.${sha256}.json`;
  await writeFile(join(directory, file), manifestContents, { mode: 0o400 });
  const finalized = { ...result(), manifest: { file, sha256 } };
  await writeFile(join(directory, "result.json"), `${JSON.stringify(finalized)}\n`, { mode: 0o400 });
  return finalized;
}
