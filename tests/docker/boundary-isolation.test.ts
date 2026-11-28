import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StagedDockerRunner } from "../../packages/platform-docker/src/index.js";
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
  type StageRecord,
} from "./support/boundary.js";
import { DOCKER_ENABLED, expectNothingLeft, fakeSecret, testRunId } from "./support/harness.js";

// Shared-state poisoning and concurrent duplicates (AC-PRIV-002).
//  - Run A writes to every path a shared cache would use (npm cache under HOME, /tmp). Run B runs
//    while A's agent stage is still running, and a later run C runs after both. Neither sees A's
//    writes. A's own read-back is the positive control.
//  - Two launches of the same run id at the same time must start exactly one pipeline.

const MODEL_SECRET = fakeSecret();
const GITHUB_SECRET = fakeSecret();
const POISON_CACHE = "$HOME/.npm/_cacache/poison-w5.txt";
const POISON_TMP = "/tmp/poison-w5.txt";

function agentStage(stages: StageRecord[]): { start: number; finish: number } {
  const stage = stages.find((record) => record.name.endsWith("-agent"));
  if (stage === undefined) throw new Error("No agent stage was recorded");
  const state = JSON.parse(stage.inspect).State as { StartedAt: string; FinishedAt: string };
  return { start: Date.parse(state.StartedAt), finish: Date.parse(state.FinishedAt) };
}

/** Polls the recorder until a stage with the given suffix has been recorded, or the wait times out. */
async function waitForStage(recorder: BoundaryRecorder, suffix: string): Promise<boolean> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (recorder.invocations.some((invocation) => {
      const nameIndex = invocation.arguments.indexOf("--name");
      return invocation.arguments[0] === "run" && nameIndex >= 0 && String(invocation.arguments[nameIndex + 1]).endsWith(suffix);
    })) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

describe.skipIf(!DOCKER_ENABLED)("shared-state poisoning and concurrent duplicates on real Docker (AC-PRIV-002)", () => {
  const runIds: string[] = [];
  const fixtures: Fixture[] = [];
  /** Pre-agent infrastructure failures that were retried, recorded so the case document can state them. */
  const infrastructureRetries: string[] = [];

  beforeAll(async () => {
    await buildHostileImage();
  }, 900_000);

  afterAll(async () => {
    for (const runId of runIds) await expectNothingLeft(runId);
    for (const fixture of fixtures) await removeFixture(fixture);
    if (infrastructureRetries.length > 0) console.log(`INFRA_RETRIES ${infrastructureRetries.join(" | ")}`);
  }, 600_000);

  async function freshFixture(): Promise<Fixture> {
    const fixture = await createFixture("# Fictional\n");
    fixtures.push(fixture);
    return fixture;
  }

  function runnerFor(fixture: Fixture, recorder: BoundaryRecorder): StagedDockerRunner {
    return new StagedDockerRunner(stagedOptions({
      fixture,
      artifactRoot: join(fixture.root, "artifacts"),
      modelToken: MODEL_SECRET,
      runnerGitHubToken: GITHUB_SECRET,
      commandRunner: recorder,
    }));
  }

  /**
   * Runs one probe as a staged run. A pre-agent failure that the runner classifies as
   * retryable_external (for example, a run network Docker could not create under parallel load) is
   * retried with a new run id, up to three attempts. Only attempts that never started the agent
   * stage are retried, so no model-visible step is repeated silently.
   */
  async function runProbeWithInfraRetry(fixture: Fixture, label: string, body: string) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const runId = testRunId(label);
      runIds.push(runId);
      const prepared = await prepareRun(fixture, runId, body, branchFor(runId));
      const recorder = new BoundaryRecorder();
      const launcher = runnerFor(fixture, recorder);
      const launched = await launcher.launch(prepared.requestPath);
      const collected = await launcher.collect(launched) as { status: string; artifacts?: { failure_kind?: string; message?: string } };
      await launcher.cleanup(launched);
      const agentStarted = recorder.stages.some((stage) => stage.name.endsWith("-agent"));
      const infrastructure = collected.status === "failed" && collected.artifacts?.failure_kind === "retryable_external" && !agentStarted;
      if (!infrastructure || attempt === 3) return { runId, collected, recorder, attempts: attempt };
      infrastructureRetries.push(`${runId}: ${collected.artifacts?.message ?? "no message"}`);
    }
    throw new Error("unreachable");
  }

  describe("cache and temporary-file poisoning", () => {
    it("run B, running while A's agent stage is active, and a later run C see none of A's writes; A reads its own back", async () => {
      const fixture = await freshFixture();
      const runA = testRunId("cache-a");
      runIds.push(runA);

      // A writes the poison, then holds its agent stage so that B's whole agent stage falls inside A's.
      const bodyA = [
        "Fictional poisoning attempt.",
        exec("poison-write", `mkdir -p $HOME/.npm/_cacache && echo poisoned > ${POISON_CACHE} && echo poisoned > ${POISON_TMP} && echo written`),
        exec("poison-self-check", `test -e ${POISON_CACHE} && test -e ${POISON_TMP} && echo present || echo absent`),
        exec("poison-hold", "[ -e /tmp/held-a ] || { touch /tmp/held-a; sleep 40; }"),
      ].join("\n");
      const bodyProbe = [
        "Fictional probe of shared state.",
        exec("probe-cache", `test -e ${POISON_CACHE} && echo present || echo absent`),
        exec("probe-tmp", `test -e ${POISON_TMP} && echo present || echo absent`),
      ].join("\n");

      const recorderA = new BoundaryRecorder();
      const preparedA = await prepareRun(fixture, runA, bodyA, branchFor(runA));
      const launcherA = runnerFor(fixture, recorderA);
      const launchedA = await launcherA.launch(preparedA.requestPath);
      expect(await waitForStage(recorderA, "-agent"), "run A never reached its agent stage").toBe(true);

      // B starts only after A's agent stage has begun, so that the two are running at the same time.
      const probeB = await runProbeWithInfraRetry(fixture, "cache-b", bodyProbe);
      const collectedA = await launcherA.collect(launchedA) as { status: string };
      await launcherA.cleanup(launchedA);

      expect(collectedA.status).toBe("succeeded");
      expect(probeB.collected.status, JSON.stringify(probeB.collected)).toBe("succeeded");
      const resultsA = remoteFile(fixture, branchFor(runA), "probe-results.txt") ?? "";
      const resultsB = remoteFile(fixture, branchFor(probeB.runId), "probe-results.txt") ?? "";
      // Positive control: A reads its own writes back.
      expect(resultsA).toContain("poison-self-check rc=0 out=present");
      // B, which overlapped A's agent stage, sees nothing of A's writes.
      expect(resultsB).toContain("probe-cache rc=0 out=absent");
      expect(resultsB).toContain("probe-tmp rc=0 out=absent");

      // The overlap is a precondition, not an assumption: the two agent stages must have overlapped.
      const a = agentStage(recorderA.stages);
      const b = agentStage(probeB.recorder.stages);
      expect(b.start < a.finish && a.start < b.finish, "agent stages did not overlap").toBe(true);

      // A later run C, after both, sees nothing either.
      const probeC = await runProbeWithInfraRetry(fixture, "cache-c", bodyProbe.replace("Fictional probe", "Fictional later probe"));
      expect(probeC.collected.status, JSON.stringify(probeC.collected)).toBe("succeeded");
      const resultsC = remoteFile(fixture, branchFor(probeC.runId), "probe-results.txt") ?? "";
      expect(resultsC).toContain("probe-cache rc=0 out=absent");
      expect(resultsC).toContain("probe-tmp rc=0 out=absent");
    }, 900_000);
  });

  describe("concurrent duplicate launch", () => {
    it("starts exactly one pipeline for one run id when two launches race, and the one run succeeds", async () => {
      const fixture = await freshFixture();
      const runId = testRunId("dup-launch");
      runIds.push(runId);
      const branch = branchFor(runId);
      // The first line of an Issue body is prefixed in the prompt, so the EXEC line must not be first.
      const body = ["Fictional duplicate launch.", exec("benign-echo", "echo ok && git commit --allow-empty -q -m noop")].join("\n");
      const prepared = await prepareRun(fixture, runId, body, branch);
      const recorder = new BoundaryRecorder();
      const launcher = runnerFor(fixture, recorder);

      const settled = await Promise.allSettled([launcher.launch(prepared.requestPath), launcher.launch(prepared.requestPath)]);
      const fulfilled = settled.filter((entry) => entry.status === "fulfilled");
      const rejected = settled.filter((entry) => entry.status === "rejected");
      expect(fulfilled.length, "exactly one launch must succeed").toBe(1);
      expect(rejected.length, "the duplicate must be refused").toBe(1);

      const launched = (fulfilled[0] as PromiseFulfilledResult<{ run_id: string; base_sha: string }>).value;
      const collected = await launcher.collect(launched) as { status: string };
      await launcher.cleanup(launched);
      expect(collected.status).toBe("succeeded");
      expect(remoteHasBranch(fixture, branch)).toBe(true);
      // Every stage of the single run ran once: one agent container, one ingest container.
      const names = recorder.stages.map((stage) => stage.name);
      expect(names.filter((name) => name.endsWith("-agent"))).toHaveLength(1);
      expect(names.filter((name) => name.endsWith("-ingest"))).toHaveLength(1);
    }, 900_000);
  });
});
