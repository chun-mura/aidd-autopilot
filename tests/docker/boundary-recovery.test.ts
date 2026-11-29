import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PermanentRunnerError } from "../../packages/core/src/index.js";
import { StagedDockerRunner } from "../../packages/platform-docker/src/index.js";
import { resourceRunId, runResourceNames } from "../../packages/platform-docker/src/run-resources.js";
import {
  branchFor,
  BoundaryRecorder,
  buildHostileImage,
  createFixture,
  exec,
  type Fixture,
  prepareRun,
  remoteFile,
  remoteHasBranch,
  removeFixture,
  stagedOptions,
} from "./support/boundary.js";
import {
  DOCKER_ENABLED,
  dockerOk,
  expectNothingLeft,
  fakeSecret,
  repositoryRoot,
  testRunId,
} from "./support/harness.js";

// Interruption and tampering (AC-PROC-003, AC-PRIV-004, AC-PRIV-007).
//  - SIGKILL of the agent container mid-run: the run ends blocked and nothing is published.
//  - a host controller that crashes mid-run (a separate process is killed): a fresh runner's collect
//    was observed to reject the run, and its cleanup left zero labeled resources. Nothing is published.
//    (That the controller maps the rejection to blocked is not tested here: see the case document.)
//  - a quarantine file changed after ingest accepted it: the host digest check rejects it.

/** Observed: a truncated quarantine result.json is refused when the host parses it, before any digest comparison. */
const TRUNCATED_RESULT_MESSAGE = "Artifact JSON is unreadable: result.json";

const MODEL_SECRET = fakeSecret();
const GITHUB_SECRET = fakeSecret();
// The hold runs once, in the first phase, so the container is alive long enough to be killed.
const HOLD = "[ -e /tmp/held ] || { touch /tmp/held; sleep 120; }";
const BODY = [
  "Fictional issue body for an interruption case.",
  exec("commit-before-hold", "echo fictional > work.txt && git add work.txt && git commit -q -m work && echo committed"),
  exec("hold-agent", HOLD),
].join("\n");

/**
 * A body whose first line is plain text. The prompt prefixes the body with "Issue body: ", so an EXEC
 * line on the first line is not at the start of a line and the hostile claude would never run it.
 */
function bodyWith(label: string, command: string): string {
  return [`Fictional issue body for the ${label} case.`, exec(label, command)].join("\n");
}

/**
 * The agent stage's own container, found by its exact name. The proxy sidecar of the same stage
 * carries the same stage label, so a label filter alone would pick the proxy.
 */
async function waitForAgent(runId: string, timeoutMs: number, diagnostics: () => string = () => ""): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const name = runResourceNames(resourceRunId(runId)).stageContainer("agent");
  const filter = ["ps", "-q", "--filter", `name=^${name}$`];
  while (Date.now() < deadline) {
    const found = (await dockerOk(filter)).trim();
    if (found.length > 0) return found.split("\n")[0]!;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The agent container of ${runId} did not start in time. ${diagnostics()}`.trim());
}

describe.skipIf(!DOCKER_ENABLED)("interruption and tampering on real Docker (AC-PROC-003, AC-PRIV-004, AC-PRIV-007)", () => {
  const runIds: string[] = [];
  const fixtures: Fixture[] = [];
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    await buildHostileImage();
  }, 900_000);

  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    for (const runId of runIds) await expectNothingLeft(runId);
    for (const fixture of fixtures) await removeFixture(fixture);
  }, 600_000);

  async function freshFixture(): Promise<Fixture> {
    const fixture = await createFixture("# Fictional\n");
    fixtures.push(fixture);
    return fixture;
  }

  function runnerFor(fixture: Fixture, recorder?: BoundaryRecorder): StagedDockerRunner {
    return new StagedDockerRunner(stagedOptions({
      fixture,
      artifactRoot: join(fixture.root, "artifacts"),
      modelToken: MODEL_SECRET,
      runnerGitHubToken: GITHUB_SECRET,
      ...(recorder === undefined ? {} : { commandRunner: recorder }),
    }));
  }

  describe("SIGKILL of the agent container mid-run", () => {
    it("ends the run blocked, publishes nothing, and leaves no labeled resource", async () => {
      const fixture = await freshFixture();
      const runId = testRunId("kill-agent");
      runIds.push(runId);
      const prepared = await prepareRun(fixture, runId, BODY, branchFor(runId));
      const launcher = runnerFor(fixture);

      const launched = await launcher.launch(prepared.requestPath);
      const agent = await waitForAgent(runId, 120_000);
      await dockerOk(["kill", "-s", "KILL", agent]);
      const collected = await launcher.collect(launched) as { status: string };
      await launcher.cleanup(launched);

      expect(collected.status).toBe("blocked");
      expect(remoteHasBranch(fixture, branchFor(runId))).toBe(false);
      const limits = JSON.parse(await readText(join(prepared.preparedDirectory, "limits.json")));
      expect(limits.stages.agent.exit_code).toBe(137);
      expect(limits.teardown).toEqual({ containers: 0, volumes: 0, networks: 0 });
    }, 900_000);
  });

  describe("host controller crash mid-run", () => {
    it("is rejected by a fresh runner's collect, cleaned up to zero leftovers, and publishes nothing", async () => {
      const fixture = await freshFixture();
      const runId = testRunId("host-crash");
      runIds.push(runId);
      const prepared = await prepareRun(fixture, runId, BODY, branchFor(runId));
      const config = {
        remote: fixture.remote,
        artifactRoot: join(fixture.root, "artifacts"),
        requestPath: prepared.requestPath,
        modelToken: MODEL_SECRET,
        runnerGitHubToken: GITHUB_SECRET,
      };
      const child = spawn(process.execPath, [
        join(repositoryRoot, "node_modules/vite-node/vite-node.mjs"),
        join(repositoryRoot, "tests/docker/support/crash-child.ts"),
      ], {
        cwd: repositoryRoot,
        env: { ...process.env, BOUNDARY_CHILD_CONFIG: JSON.stringify(config) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      let childOutput = "";
      child.stdout?.on("data", (chunk: Buffer) => { childOutput += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { childOutput += chunk.toString("utf8"); });
      await waitForAgent(runId, 180_000, () => `Child output: ${childOutput.slice(-800)}`);
      child.kill("SIGKILL");
      await exited;

      // The restarted controller has no in-memory run: it can only tear down by label and must not publish.
      const restarted = runnerFor(fixture);
      const collecting = restarted.collect({ run_id: runId, base_sha: fixture.baseSha });
      await expect(collecting).rejects.toBeInstanceOf(PermanentRunnerError);
      await restarted.cleanup({ run_id: runId, base_sha: fixture.baseSha });
      await expectNothingLeft(runId);
      expect(remoteHasBranch(fixture, branchFor(runId))).toBe(false);
    }, 900_000);
  });

  describe("a quarantine file changed after ingest accepted it", () => {
    it("is rejected by the host digest check: the run is not collected and nothing is published", async () => {
      const fixture = await freshFixture();
      const runId = testRunId("tamper-bundle");
      runIds.push(runId);
      const branch = branchFor(runId);
      const prepared = await prepareRun(fixture, runId, bodyWith("tamper-bundle", "echo ok && git commit --allow-empty -q -m noop"), branch);
      const recorder = new BoundaryRecorder();
      let tampered = false;
      recorder.afterRun.push(async (invocation, result) => {
        const nameIndex = invocation.arguments.indexOf("--name");
        const isIngest = invocation.arguments[0] === "run" && nameIndex >= 0 && String(invocation.arguments[nameIndex + 1]).endsWith("-ingest");
        if (!isIngest || result.exitCode !== 0 || tampered) return;
        // Between the ingest stage's exit and the host read: one byte appended to the accepted bundle.
        const { appendFile } = await import("node:fs/promises");
        await appendFile(join(prepared.preparedDirectory, "quarantine", "branch.bundle"), "x");
        tampered = true;
      });
      const launcher = runnerFor(fixture, recorder);
      const launched = await launcher.launch(prepared.requestPath);
      const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string> };
      // The digest check, not a missing-bundle or other failure, is what fails the run. It ends as a failed result that names it.
      expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
      expect(collected.artifacts.message).toContain("Artifact digest does not match: branch.bundle");
      await launcher.cleanup(launched);

      expect(tampered).toBe(true);
      expect(remoteHasBranch(fixture, branch)).toBe(false);
    }, 900_000);

    it("positive control: the same run without tampering is collected and its branch is published", async () => {
      const fixture = await freshFixture();
      const runId = testRunId("tamper-control");
      runIds.push(runId);
      const branch = branchFor(runId);
      const prepared = await prepareRun(fixture, runId, bodyWith("tamper-control", "echo ok && git commit --allow-empty -q -m noop"), branch);
      const launcher = runnerFor(fixture, new BoundaryRecorder());
      const launched = await launcher.launch(prepared.requestPath);
      const collected = await launcher.collect(launched) as { status: string };
      await launcher.cleanup(launched);

      expect(collected.status).toBe("succeeded");
      expect(remoteHasBranch(fixture, branch)).toBe(true);
      // The EXEC line ran: its own output and exit status are in the published probe results.
      expect(remoteFile(fixture, branch, "probe-results.txt")).toContain("tamper-control rc=0 out=ok");
    }, 900_000);

    it("is rejected by the host digest check when result.json in quarantine is truncated", async () => {
      const fixture = await freshFixture();
      const runId = testRunId("tamper-result");
      runIds.push(runId);
      const branch = branchFor(runId);
      const prepared = await prepareRun(fixture, runId, bodyWith("tamper-result", "echo ok && git commit --allow-empty -q -m noop"), branch);
      const recorder = new BoundaryRecorder();
      let truncated = false;
      recorder.afterRun.push(async (invocation, result) => {
        const nameIndex = invocation.arguments.indexOf("--name");
        const isIngest = invocation.arguments[0] === "run" && nameIndex >= 0 && String(invocation.arguments[nameIndex + 1]).endsWith("-ingest");
        if (!isIngest || result.exitCode !== 0 || truncated) return;
        const { truncate } = await import("node:fs/promises");
        await truncate(join(prepared.preparedDirectory, "quarantine", "result.json"), 10);
        truncated = true;
      });
      const launcher = runnerFor(fixture, recorder);
      const launched = await launcher.launch(prepared.requestPath);
      const collected = await launcher.collect(launched) as { status: string; artifacts: Record<string, string> };
      expect(collected).toMatchObject({ status: "failed", artifacts: { failure_code: "runner_stage_failed" } });
      expect(collected.artifacts.message).toContain(TRUNCATED_RESULT_MESSAGE);
      await launcher.cleanup(launched);

      expect(truncated).toBe(true);
      expect(remoteHasBranch(fixture, branch)).toBe(false);
    }, 900_000);
  });
});

async function readText(path: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(path, "utf8");
}
