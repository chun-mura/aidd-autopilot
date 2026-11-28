import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { FileRunArtifacts } from "../src/file-run-artifacts.js";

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
