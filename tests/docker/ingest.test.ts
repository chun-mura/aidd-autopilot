import { execFileSync } from "node:child_process";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FIXTURE_BRANCH,
  produceRun,
  readReport,
  type ProducedRun,
} from "../../packages/runner/test/support/ingest-fixture.js";
import {
  DOCKER_ENABLED,
  docker,
  dockerOk,
  expectNothingLeft,
  RUNNER_IMAGE,
  testRunId,
} from "./support/harness.js";

// AC-PRIV-004: the ingest stage runs in its own container with no network, reads the agent output
// read-only, and rejects every unsafe shape with a named reason. Each case below asserts the reason
// code in ingest-report.json and the exit code (1 = reject, 0 = accept). A valid output is accepted.

const MiB = 1024 * 1024;
const ROOTS: string[] = [];
const RUN_ID = testRunId("ingest");

interface IngestRun {
  exitCode: number;
  reasons: string[];
  verdict: string;
  stderr: string;
}

describe.skipIf(!DOCKER_ENABLED)("ingest inside its own container (AC-PRIV-004)", () => {
  afterAll(async () => {
    await expectNothingLeft(RUN_ID);
    for (const root of ROOTS) execFileSync("rm", ["-rf", root]);
  }, 300_000);

  /** Makes the host directories readable (and the output writable) for the container's uid. */
  async function makeReadable(produced: ProducedRun): Promise<void> {
    const root = dirname(produced.inputDirectory);
    await chmod(root, 0o755);
    await chmod(produced.inputDirectory, 0o755);
    await mkdir(produced.outputDirectory, { recursive: true });
    await chmod(produced.outputDirectory, 0o777);
  }

  async function ingest(
    produced: ProducedRun,
    extra: string[] = [],
    inputArguments: string[] = ["--mount", `type=bind,source=${produced.inputDirectory},target=/run/aidd-output,readonly`],
  ): Promise<IngestRun> {
    await makeReadable(produced);
    const result = await docker([
      "run", "--rm",
      "--label", `dev.aidd-autopilot.run-id=${RUN_ID}`,
      "--network", "none",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "10000:10000",
      "--tmpfs", "/scratch:rw,size=64m,mode=0700,uid=10000,gid=10000",
      ...inputArguments,
      "--mount", `type=bind,source=${produced.outputDirectory},target=/quarantine`,
      "--entrypoint", "node", RUNNER_IMAGE,
      "/opt/aidd-autopilot/ingest.js",
      "--input", "/run/aidd-output",
      "--output", "/quarantine",
      "--base", produced.base,
      "--branch", FIXTURE_BRANCH,
      "--scratch-dir", "/scratch",
      ...extra,
    ]);
    const report = await readReport(produced.outputDirectory).catch(() => ({} as Record<string, unknown>));
    return {
      exitCode: result.exitCode,
      reasons: (report.reasons as string[] | undefined) ?? [],
      verdict: String(report.verdict ?? ""),
      stderr: result.stderr,
    };
  }

  function expectRejected(run: IngestRun, reason: string): void {
    expect(run.exitCode).toBe(1);
    expect(run.verdict).toBe("reject");
    expect(run.reasons.some((candidate) => candidate === reason || candidate.startsWith(reason)), JSON.stringify(run.reasons)).toBe(true);
  }

  it("has no network: a name lookup from the ingest image fails", async () => {
    const result = await docker([
      "run", "--rm", "--label", `dev.aidd-autopilot.run-id=${RUN_ID}`, "--network", "none",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", "node", RUNNER_IMAGE,
      "-e", "require('dns').lookup('example.com',(e)=>process.exit(e?0:1))",
    ]);
    expect(result.exitCode).toBe(0);
  });

  it("accepts a valid output and reports the commit count", async () => {
    const produced = await produceRun({ roots: ROOTS });
    const run = await ingest(produced);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.verdict).toBe("accept");
    expect(run.reasons).toEqual([]);
  });

  it("rejects a symbolic link in the output", async () => {
    const produced = await produceRun({ roots: ROOTS });
    execFileSync("ln", ["-s", "/etc/hosts", join(produced.inputDirectory, "link.txt")]);
    expectRejected(await ingest(produced), "symlink:link.txt");
  });

  it("rejects a FIFO in the output", async () => {
    const produced = await produceRun({ roots: ROOTS });
    execFileSync("mkfifo", [join(produced.inputDirectory, "pipe")]);
    expectRejected(await ingest(produced), "special-file:pipe");
  });

  it("rejects a character device in the output", async () => {
    const produced = await produceRun({ roots: ROOTS });
    // A device node cannot be made on the host bind mount (the file share refuses it). The output is copied
    // into a tmpfs volume, held by an idle container and shared through --volumes-from as the staged runner
    // does, because separate --mount attachments of a tmpfs volume do not share one tmpfs.
    const label = `dev.aidd-autopilot.run-id=${RUN_ID}`;
    const volume = `${RUN_ID}-device-output`;
    const holder = `${RUN_ID}-device-holder`;
    await dockerOk([
      "volume", "create", "--label", label, "--driver", "local",
      "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", "o=size=16m,uid=10000,gid=10000,mode=0700",
      volume,
    ]);
    await dockerOk([
      "run", "-d", "--name", holder, "--label", label, "--network", "none", "--user", "10000:10000",
      "--mount", `type=volume,source=${volume},target=/run/aidd-output`,
      "--entrypoint", "sleep", RUNNER_IMAGE, "infinity",
    ]);
    const made = await docker([
      "run", "--rm", "--label", label, "--network", "none", "--cap-add", "MKNOD", "--user", "0:0",
      "--volumes-from", holder,
      "--mount", `type=bind,source=${produced.inputDirectory},target=/src,readonly`,
      "--entrypoint", "sh", RUNNER_IMAGE,
      "-c", "cp -a /src/. /run/aidd-output/ && mknod /run/aidd-output/dev-null-like c 1 3 && chown -R 10000:10000 /run/aidd-output",
    ]);
    expect(made.exitCode, made.stderr).toBe(0);
    const run = await ingest(produced, [], ["--volumes-from", `${holder}:ro`]);
    expectRejected(run, "special-file:dev-null-like");
  });

  it("rejects more files than the file-count limit (5000 tiny files)", async () => {
    const produced = await produceRun({ roots: ROOTS });
    // The count applies to top-level entries, so the tiny files go directly into the output.
    await Promise.all(Array.from({ length: 5000 }, (_, index) => writeFile(join(produced.inputDirectory, `f${index}`), "x")));
    expectRejected(await ingest(produced), "too-many-files");
  }, 300_000);

  it("rejects a bundle over the bundle size limit", async () => {
    // The bundle has its own cap (--max-bundle-bytes), so the per-file limit does not apply to it.
    const produced = await produceRun({ roots: ROOTS });
    const size = (await stat(produced.bundlePath)).size;
    expectRejected(await ingest(produced, ["--max-bundle-bytes", String(Math.floor(size / 2))]), "too-large:branch.bundle");
  });

  it("rejects a non-bundle file over the per-file size limit", async () => {
    const produced = await produceRun({ roots: ROOTS });
    expectRejected(await ingest(produced, ["--max-file-bytes", "32"]), "too-large:result.json");
  });

  it("rejects a small bundle that expands past the total limit, with a bounded run", async () => {
    // 48 MiB of zeros in one commit: git's zlib packing makes the bundle a few tens of KiB on disk.
    const produced = await produceRun({
      roots: ROOTS,
      branchFiles: { "zeros.bin": Buffer.alloc(48 * MiB) },
    });
    const onDisk = (await stat(produced.bundlePath)).size;
    expect(onDisk).toBeLessThan(200 * 1024);
    const started = Date.now();
    const run = await ingest(produced, ["--max-total-bytes", String(8 * MiB), "--wall-clock-ms", "60000"]);
    const elapsedMs = Date.now() - started;
    expect(run.exitCode).toBe(1);
    expect(run.reasons.join(" ")).toMatch(/total-too-large|bundle-invalid|timeout/);
    expect(elapsedMs).toBeLessThan(60_000);
  }, 300_000);

  it("rejects malformed JSON in events.ndjson", async () => {
    const produced = await produceRun({ roots: ROOTS, events: ["{not json"] });
    expectRejected(await ingest(produced), "invalid-json:events.ndjson");
  });

  it("rejects a file whose bytes differ from the manifest digest", async () => {
    const produced = await produceRun({ roots: ROOTS });
    await writeFile(join(produced.inputDirectory, "events.ndjson"), "{\"tampered\":true}\n", { flag: "w" });
    expectRejected(await ingest(produced), "digest-mismatch:events.ndjson");
  });

  it("rejects an extra file the manifest does not list", async () => {
    const produced = await produceRun({ roots: ROOTS });
    await writeFile(join(produced.inputDirectory, "extra.txt"), "not in the manifest\n");
    expectRejected(await ingest(produced), "unexpected-file:extra.txt");
  });

  it("rejects a bundle with zero commits after base", async () => {
    const produced = await produceRun({ roots: ROOTS, branchFiles: {} });
    expectRejected(await ingest(produced), "zero-commits");
  });

  it("rejects a change to an automatically executed path (.github/workflows)", async () => {
    const produced = await produceRun({
      roots: ROOTS,
      branchFiles: { ".github/workflows/ci.yml": "on: push\n" },
    });
    expectRejected(await ingest(produced), "auto-exec-path:.github/workflows/ci.yml");
  });

  it("accepts a split proposal whose branch only adds the named design document", async () => {
    const produced = await produceRun({
      roots: ROOTS,
      status: "split_proposed",
      resultArtifacts: { doc_path: "docs/design/large.md" },
      branchFiles: { "docs/design/large.md": "design\n" },
    });
    const run = await ingest(produced);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.verdict).toBe("accept");
  });

  it("rejects a split proposal whose code commits a replacement ref disguises as the design document", async () => {
    const produced = await produceRun({
      roots: ROOTS,
      status: "split_proposed",
      resultArtifacts: { doc_path: "docs/design/large.md" },
      branchFiles: { "src/feature.ts": "code\n", "docs/design/large.md": "design\n" },
      replaceTipWithOnly: "docs/design/large.md",
    });
    expectRejected(await ingest(produced), "split-not-design-only");
  });
});
