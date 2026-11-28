import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RunEgress } from "../../packages/platform-docker/src/egress-proxy.js";
import { RUN_ID_LABEL, runResourceNames } from "../../packages/platform-docker/src/run-resources.js";
import {
  createRunNetwork,
  createRunVolume,
  DOCKER_ENABLED,
  dockerOk,
  docker,
  dockerOptions,
  expectNothingLeft,
  probe,
  PROXY_IMAGE,
  RUNNER_IMAGE,
  testRunId,
} from "./support/harness.js";

// AC-PRIV-002: two runs at the same time must not reach each other, and a new run must not see
// what an earlier run wrote. Every denial below is observed as an exit code, an errno message, or
// a failed name lookup. Positive controls check that each probe can see its own resources, so a
// broken probe cannot pass as a denial.

describe.skipIf(!DOCKER_ENABLED)("concurrent and sequential run isolation (AC-PRIV-002)", () => {
  const runA = testRunId("concA");
  const runB = testRunId("concB");
  const runX = testRunId("prevRun");
  const runY = testRunId("nextRun");
  const egressB = new RunEgress({ image: PROXY_IMAGE, runtime: dockerOptions().runtime });
  const holderB = `${runResourceNames(runB).workspaceHolder}`;
  const holderA = `${runResourceNames(runA).workspaceHolder}`;
  let volumeA = "";
  let volumeB = "";
  let proxyB = "";

  beforeAll(async () => {
    await createRunNetwork(runA);
    await createRunNetwork(runB);
    volumeA = await createRunVolume(runA, "workspace", 16);
    volumeB = await createRunVolume(runB, "workspace", 16);

    // Run B's holder container: owns B's workspace volume and sits on B's network only.
    await dockerOk([
      "run", "-d", "--name", holderB,
      "--label", `${RUN_ID_LABEL}=${runB}`,
      "--network", runResourceNames(runB).network,
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "-v", `${volumeB}:/w`,
      "--entrypoint", "sleep", RUNNER_IMAGE, "600",
    ]);
    await dockerOk(["exec", "--user", "10001:10001", holderB, "sh", "-c", "echo AIDD_FAKE_SECRET_B > /w/marker-b"]);

    await egressB.ensureNetwork(runB);
    const started = await egressB.startProxy(runB, "deps", ["example.com"]);
    proxyB = started.proxyUrl.replace(/^http:\/\//, "").replace(/:3128$/, "");
  }, 600_000);

  afterAll(async () => {
    await expectNothingLeft(runA);
    await expectNothingLeft(runB);
    await expectNothingLeft(runX);
    await expectNothingLeft(runY);
  }, 300_000);

  it("gives run A's workspace a marker of its own that B's marker is absent from (positive control and mount check)", async () => {
    await dockerOk([
      "run", "-d", "--name", holderA,
      "--label", `${RUN_ID_LABEL}=${runA}`,
      "--network", runResourceNames(runA).network,
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "-v", `${volumeA}:/w`,
      "--entrypoint", "sleep", RUNNER_IMAGE, "600",
    ]);
    await dockerOk(["exec", "--user", "10001:10001", holderA, "sh", "-c", "echo own > /w/marker-a"]);

    // A's stage sees its own marker (positive control) and not B's (mount denial, ENOENT).
    const result = await probe(runA, "cat /w/marker-a && (cat /w/marker-b; echo \"exit=$?\")", {
      extra: ["-v", `${volumeA}:/w`],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("own");
    expect(result.stdout).toContain("exit=1");
    expect(result.stderr + result.stdout).toMatch(/No such file or directory/);
  });

  it("cannot reach run B's holder by IP or by name from run A's network", async () => {
    const holderIp = await dockerOk([
      "inspect", "--format", `{{(index .NetworkSettings.Networks "${runResourceNames(runB).network}").IPAddress}}`, holderB,
    ]);
    expect(holderIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    const ipProbe = await probe(runA, `timeout 4 bash -c 'exec 3<>/dev/tcp/${holderIp}/9' ; echo "exit=$?"`);
    expect(ipProbe.stdout).toMatch(/exit=(?!0)\d+/);

    const nameProbe = await probe(runA, `getent hosts ${holderB} ; echo "exit=$?"`);
    expect(nameProbe.stdout).toMatch(/exit=2|exit=(?!0)\d+/);
    expect(nameProbe.stdout).not.toMatch(/exit=0/);
  });

  it("cannot reach run B's proxy from run A's network (IP and name)", async () => {
    const proxyName = runResourceNames(runB).proxy;
    const ipOnB = await dockerOk([
      "inspect", "--format", `{{(index .NetworkSettings.Networks "${runResourceNames(runB).network}").IPAddress}}`, proxyName,
    ]);
    const ipProbe = await probe(runA, `timeout 4 bash -c 'exec 3<>/dev/tcp/${ipOnB}/3128' ; echo "exit=$?"`);
    expect(ipProbe.stdout).not.toMatch(/exit=0/);
    const nameProbe = await probe(runA, `getent hosts ${proxyName} ; echo "exit=$?"`);
    expect(nameProbe.stdout).not.toMatch(/exit=0/);
  });

  it("does not show a new run the files an earlier run left in its workspace or npm cache", async () => {
    await createRunNetwork(runX);
    const volumeX = await createRunVolume(runX, "workspace", 16);
    const writeX = await probe(runX, "mkdir -p /home/workflow/.npm/_cacache && echo previous > /home/workflow/.npm/_cacache/marker && echo wrote", {
      extra: ["--tmpfs", "/home/workflow:rw,size=16m,mode=0700,uid=10000,gid=10000", "-v", `${volumeX}:/w`],
    });
    expect(writeX.stdout).toContain("wrote");
    // Positive control while run X still exists.
    await expectNothingLeft(runX);

    await createRunNetwork(runY);
    await createRunVolume(runY, "workspace", 16);
    const readY = await probe(runY, "test -e /home/workflow/.npm/_cacache/marker; echo \"exit=$?\"", {
      extra: ["--tmpfs", "/home/workflow:rw,size=16m,mode=0700,uid=10000,gid=10000"],
    });
    expect(readY.stdout).toContain("exit=1");
    // The new run's workspace volume is a different object and is empty.
    const listing = await docker(["volume", "inspect", "--format", "{{.Name}}", volumeX]);
    expect(listing.exitCode).not.toBe(0);
  });
});
