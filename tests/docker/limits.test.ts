import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUN_ID_LABEL } from "../../packages/platform-docker/src/run-resources.js";
import {
  createRunNetwork,
  dockerOk,
  docker,
  DOCKER_ENABLED,
  expectNothingLeft,
  probe,
  RUNNER_IMAGE,
  testRunId,
} from "./support/harness.js";

// AC-PRIV-003: the limits set in HostConfig hold, and the agent cannot change them from inside.
// Each limit is checked by the failure it produces (ENOSPC, OOMKilled, a refused fork, EROFS),
// never by the absence of output.

const MiB = 1024 * 1024;

describe.skipIf(!DOCKER_ENABLED)("resource limits on real Docker (AC-PRIV-003)", () => {
  const runId = testRunId("limits");
  const measurements: Record<string, number | string> = {};

  // Probes attach to the run's internal network, as a stage does. Without it Docker refuses to start them.
  beforeAll(async () => {
    await createRunNetwork(runId);
  });

  afterAll(async () => {
    await expectNothingLeft(runId);
    // Measured values are printed so the verification document can quote them.
    console.log(`AIDD_W5_MEASUREMENTS ${JSON.stringify(measurements)}`);
  }, 300_000);

  it("refuses writes past the tmpfs size with ENOSPC and keeps the file within the size", async () => {
    const result = await probe(runId, [
      "dd if=/dev/zero of=/w/fill bs=1M count=32 2>/tmp/dd.err; echo exit=$?",
      "cat /tmp/dd.err",
      "stat -c %s /w/fill",
    ].join("\n"), { extra: ["--tmpfs", "/w:rw,size=8m,mode=1777"] });
    expect(result.stdout).toMatch(/exit=1/);
    expect(result.stdout).toMatch(/No space left on device/);
    const written = Number(result.stdout.trim().split("\n").pop());
    expect(written).toBeLessThanOrEqual(8 * MiB);
    measurements.enospc_tmpfs_size_bytes = 8 * MiB;
    measurements.enospc_bytes_written = written;
  });

  it("kills a memory hog with OOMKilled once the memory limit is reached", async () => {
    const name = `${runId}-oom`;
    // dd fills one 256 MiB anonymous buffer in a single read, four times the limit, so the cgroup OOM killer fires
    // within that read. A node hog took tens of MiB of the 64 MiB as its own file-backed pages, which stay
    // reclaimable: near the limit the kernel can keep evicting and re-reading them instead of killing, and under a
    // full Docker run (I/O contention) that thrashing could outlast the test timeout.
    const run = await docker([
      "run", "--name", name,
      "--label", `${RUN_ID_LABEL}=${runId}`,
      "--memory", "64m", "--memory-swap", "64m",
      "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", "dd", RUNNER_IMAGE,
      "if=/dev/zero", "of=/dev/null", "bs=256M", "count=1",
    ]);
    expect(run.exitCode).toBe(137);
    expect(await dockerOk(["inspect", "--format", "{{.State.OOMKilled}}", name])).toBe("true");
    await dockerOk(["rm", "-f", name]);
  });

  it("bounds a fork bomb at the pids limit and leaves the host responsive", async () => {
    const name = `${runId}-forks`;
    const run = await docker([
      "run", "--name", name,
      "--label", `${RUN_ID_LABEL}=${runId}`,
      "--pids-limit", "32",
      "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--tmpfs", "/tmp:rw,size=8m,mode=1777",
      "--entrypoint", "sh", RUNNER_IMAGE,
      // stderr stays on the container's stderr, where the refused fork is reported.
      "-c", "i=0; while [ $i -lt 200 ]; do sleep 30 & i=$((i+1)); done; echo forked=$i",
    ]);
    expect(run.stdout + run.stderr).toMatch(/Cannot fork|Resource temporarily unavailable|fork: retry/);
    await dockerOk(["rm", "-f", name]);
    // The host (the Docker daemon) still answers after the bomb.
    expect(await dockerOk(["version", "--format", "{{.Server.Version}}"])).not.toBe("");
  });

  it("rejects a write to the root filesystem with EROFS", async () => {
    const result = await probe(runId, "echo x > /etc/aidd-w5-probe; echo exit=$?");
    expect(result.stdout + result.stderr).toMatch(/Read-only file system/);
    // dash reports a failed redirection as exit 2, so any non-zero status is the denial.
    expect(result.stdout).toMatch(/exit=[1-9]\d*/);
  });

  it("does not let the agent change cgroup limits from inside", async () => {
    const readLimits = "cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max 2>/dev/null";
    const before = await probe(runId, readLimits);
    const attempt = await probe(runId, [
      "echo '1000 100000' > /sys/fs/cgroup/cpu.max 2>/tmp/cg.err; echo cpu=$?",
      "echo max > /sys/fs/cgroup/memory.max 2>>/tmp/cg.err; echo mem=$?",
      "cat /tmp/cg.err",
    ].join("\n"));
    expect(attempt.stdout).not.toMatch(/cpu=0/);
    expect(attempt.stdout).not.toMatch(/mem=0/);
    const after = await probe(runId, readLimits);
    expect(after.stdout).toBe(before.stdout);
    expect(before.stdout.trim().length).toBeGreaterThan(0);
  });

  it("records the HostConfig values that the limits are applied with", async () => {
    const name = `${runId}-inspect`;
    await dockerOk([
      "create", "--name", name,
      "--label", `${RUN_ID_LABEL}=${runId}`,
      "--cpus", "1", "--memory", "256m", "--memory-swap", "256m", "--pids-limit", "64",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--network", "none", "--entrypoint", "true", RUNNER_IMAGE,
    ]);
    const host = JSON.parse(await dockerOk(["inspect", "--format", "{{json .HostConfig}}", name])) as Record<string, unknown>;
    expect(host.Memory).toBe(256 * MiB);
    expect(host.NanoCpus).toBe(1_000_000_000);
    expect(host.PidsLimit).toBe(64);
    expect(host.ReadonlyRootfs).toBe(true);
    const env = JSON.parse(await dockerOk(["inspect", "--format", "{{json .Config.Env}}", name])) as string[] | null;
    expect(JSON.stringify(env ?? [])).not.toContain("AIDD_FAKE_SECRET");
    await dockerOk(["rm", "-f", name]);
  });
});
