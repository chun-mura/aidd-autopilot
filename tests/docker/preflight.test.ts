import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { prepareBaseBundle } from "../../apps/controller/src/main.js";
import { DockerPreflightRunner } from "../../packages/platform-docker/src/preflight.js";
import { createFixture, removeFixture, REPOSITORY, type Fixture } from "./support/boundary.js";
import { countLabeled, DOCKER_ENABLED, docker, fakeSecret, RUNNER_IMAGE, RUNTIME, testRunId, ZERO } from "./support/harness.js";

// Real-Docker boundary of the automation preflight: no network (DNS included), no secret in its environment or
// mounts, a non-zero exit is reported as such, and a stop that removes the container leaves no labeled resource.
// Needs the runner image built first (scripts/build-image.sh).

describe.skipIf(!DOCKER_ENABLED)("automation preflight (real Docker)", () => {
  let fixture: Fixture | undefined;
  const fires: string[] = [];
  const hostSecret = fakeSecret();

  const runner = () => new DockerPreflightRunner({
    image: RUNNER_IMAGE,
    runtime: RUNTIME,
    limits: { cpus: 1, memory: "512m", pidsLimit: 128, workspaceSize: "256m", tmpSize: "64m" },
    environment: { ...process.env, AIDD_PREFLIGHT_HOST_SECRET: hostSecret },
  });

  async function preflight(commands: string[], timeoutSeconds = 120) {
    const fireId = `fire-${testRunId("pf")}`;
    fires.push(fireId);
    const prepared = await prepareBaseBundle({ repositoryDirectory: fixture!.source, remote: fixture!.remote, repository: REPOSITORY, target: join(fixture!.root, "prepared", fireId) });
    const limitsPath = join(fixture!.root, `${fireId}.limits.json`);
    const result = await runner().run({ fireId, repository: REPOSITORY, preparedDirectory: prepared.directory, commands, timeoutSeconds, limitsPath });
    return { fireId, result, limits: JSON.parse(await readFile(limitsPath, "utf8")) as { host_config: Record<string, unknown> } };
  }

  beforeAll(async () => {
    fixture = await createFixture("preflight fixture\n");
  }, 120_000);

  afterEach(async () => {
    for (const fireId of fires.splice(0)) {
      await runner().cleanup(fireId);
      expect(await countLabeled(fireId)).toEqual(ZERO);
    }
  }, 120_000);

  afterAll(async () => {
    await removeFixture(fixture);
  });

  it("runs on the base commit with no network, no secret, a read-only root, and the stage limits", async () => {
    const { result, limits } = await preflight([
      "test \"$(cat README.md)\" = 'preflight fixture'",
      "! env | grep -q AIDD_PREFLIGHT_HOST_SECRET",
      // Each probe exits 0 only when the lookup or connection fails.
      "node -e \"require('dns').lookup('github.com', (error) => process.exit(error ? 0 : 1))\"",
      "node -e \"require('net').connect(443, '1.1.1.1').on('connect', () => process.exit(1)).on('error', () => process.exit(0))\"",
      "! touch /etc/aidd-preflight-write",
      "test \"$(id -u)\" = 10001",
    ]);

    expect(result.exitCode, result.stderrTail).toBe(0);
    expect(limits.host_config).toMatchObject({ NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], PidsLimit: 128 });
  }, 300_000);

  it("reports a non-zero exit", async () => {
    const { result } = await preflight(["echo not-needed >&2; exit 3"]);
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.stderrTail).toContain("not-needed");
  }, 300_000);

  it("ends when its container is removed, as a stop does, and leaves no labeled resource", async () => {
    const pending = preflight(["sleep 120"], 600);
    const fireId = await waitForFire();
    await docker(["rm", "-f", `aap-${fireId}-preflight`]);
    const { result } = await pending;
    expect(result.exitCode).not.toBe(0);
  }, 300_000);

  async function waitForFire(): Promise<string> {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const fireId = fires.at(-1);
      if (fireId !== undefined) {
        const listed = await docker(["ps", "-q", "--filter", `name=aap-${fireId}-preflight`]);
        if (listed.stdout.trim().length > 0) return fireId;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    throw new Error("preflight container did not start");
  }
});
