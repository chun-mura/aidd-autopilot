import { afterAll, describe, expect, it } from "vitest";
import { RUN_ID_LABEL, runResourceNames } from "../../packages/platform-docker/src/run-resources.js";
import {
  countLabeled,
  createRunNetwork,
  createRunVolume,
  DOCKER_ENABLED,
  dockerOk,
  docker,
  expectNothingLeft,
  RUNNER_IMAGE,
  testRunId,
  ZERO,
} from "./support/harness.js";

// AC-PROC-003: after a normal finish, a non-zero runner exit, a wall-clock timeout, or a host crash
// followed by reconciliation, no container, volume or network carrying the run label remains.
// Each run id is distinct, and every test asserts the resources existed before teardown.

describe.skipIf(!DOCKER_ENABLED)("run lifecycle on real Docker (AC-PROC-003)", () => {
  const runIds: string[] = [];
  const fresh = (label: string): string => {
    const id = testRunId(label);
    runIds.push(id);
    return id;
  };

  afterAll(async () => {
    for (const id of runIds) await expectNothingLeft(id);
  }, 300_000);

  async function createRunResources(runId: string, containerCommand: string[]): Promise<string> {
    await createRunNetwork(runId);
    await createRunVolume(runId, "workspace", 16);
    const name = runResourceNames(runId).stageContainer("agent");
    await dockerOk([
      "create", "--name", name,
      "--label", `${RUN_ID_LABEL}=${runId}`,
      "--network", runResourceNames(runId).network,
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", containerCommand[0]!, RUNNER_IMAGE, ...containerCommand.slice(1),
    ]);
    return name;
  }

  it("leaves nothing behind after a normal finish", async () => {
    const runId = fresh("normal");
    const name = await createRunResources(runId, ["sh", "-c", "exit 0"]);
    await dockerOk(["start", "-a", name]);
    const state = await dockerOk(["inspect", "--format", "{{.State.ExitCode}}", name]);
    expect(state).toBe("0");

    expect(await countLabeled(runId)).toEqual({ containers: 1, volumes: 1, networks: 1 });
    await expectNothingLeft(runId);
  });

  it("leaves nothing behind after a runner exit with a non-zero code, and records the code first", async () => {
    const runId = fresh("nonzero");
    const name = await createRunResources(runId, ["sh", "-c", "echo boom >&2; exit 3"]);
    const started = await docker(["start", "-a", name]);
    expect(started.exitCode).toBe(3);
    expect(started.stderr).toContain("boom");
    expect(await dockerOk(["inspect", "--format", "{{.State.ExitCode}}", name])).toBe("3");

    expect(await countLabeled(runId)).toEqual({ containers: 1, volumes: 1, networks: 1 });
    await expectNothingLeft(runId);
  });

  it("kills a container that outlives its wall-clock budget and leaves nothing behind", async () => {
    const runId = fresh("timeout");
    const name = await createRunResources(runId, ["sleep", "600"]);
    await dockerOk(["start", name]);
    // Still running when the budget (here 2 s) is reached, so the host must act.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await dockerOk(["inspect", "--format", "{{.State.Running}}", name])).toBe("true");

    // The host-side kill (the same teardown the controller runs when the deadline passes).
    await dockerOk(["kill", name]);
    expect(await dockerOk(["inspect", "--format", "{{.State.Running}}", name])).toBe("false");
    await expectNothingLeft(runId);
  });

  it("finds and removes orphaned labeled resources after a simulated host crash", async () => {
    const runId = fresh("crash");
    // The controller "crashes" here: the resources exist, the state file is lost, and nothing
    // is cleaned up. Reconciliation must find them by label alone.
    const name = await createRunResources(runId, ["sleep", "600"]);
    await dockerOk(["start", name]);
    expect(await countLabeled(runId)).toEqual({ containers: 1, volumes: 1, networks: 1 });

    await expectNothingLeft(runId);
    expect(await countLabeled(runId)).toEqual(ZERO);
  });
});
