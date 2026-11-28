import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RunEgress } from "../../packages/platform-docker/src/egress-proxy.js";
import {
  runDocker,
  runResourceNames,
  teardownRun,
  type RunLeftovers,
} from "../../packages/platform-docker/src/run-resources.js";

// Real-Docker boundary tests for the per-run egress network. They build the
// proxy image, start two runs, and probe the proxy from client containers on
// those networks. Only example.com, localtest.me and denied IP literals are
// named; the IP literals must never be reached.

const enabled = process.env.AIDD_DOCKER_TESTS === "1";
const PROXY_IMAGE = "aidd-autopilot-proxy:test";
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const ALLOWLIST = ["example.com", "localtest.me"];
const LATENCY_LIMIT_MS = 3000;

function randomRunId(): string {
  return `test-${randomBytes(4).toString("hex")}`;
}

interface ProbeResult {
  target: string;
  status: string;
  elapsedMs: number;
}

describe.skipIf(!enabled)("per-run egress network (real Docker)", () => {
  const runA = randomRunId();
  const runB = randomRunId();
  const namesA = runResourceNames(runA);
  const namesB = runResourceNames(runB);
  const egressA = new RunEgress({ image: PROXY_IMAGE });
  const egressB = new RunEgress({ image: PROXY_IMAGE });
  let proxyUrlA = "";
  let proxyIpA = "";
  let proxyIpB = "";

  beforeAll(async () => {
    const built = await runDocker({}, [
      "build", "-q",
      "-f", join(repositoryRoot, "image/proxy/Dockerfile"),
      "-t", PROXY_IMAGE,
      repositoryRoot,
    ]);
    expect(built.exitCode, built.stderr).toBe(0);

    await egressA.ensureNetwork(runA);
    const startedA = await egressA.startProxy(runA, "deps", ALLOWLIST);
    proxyUrlA = startedA.proxyUrl;
    await egressB.ensureNetwork(runB);
    await egressB.startProxy(runB, "deps", ALLOWLIST);
    proxyIpA = await ipOn(namesA.proxy, namesA.network);
    proxyIpB = await ipOn(namesB.proxy, namesB.network);
  }, 600_000);

  afterAll(async () => {
    const a = await teardownRun(runA);
    const b = await teardownRun(runB);
    expect({ a, b }).toEqual({
      a: { containers: 0, volumes: 0, networks: 0 },
      b: { containers: 0, volumes: 0, networks: 0 },
    });
  }, 300_000);

  it("runs the proxy with a read-only root, dropped capabilities, no-new-privileges, and a non-root user", async () => {
    const inspected = await runDocker({}, ["inspect", "--format", "{{json .HostConfig}}", namesA.proxy]);
    expect(inspected.exitCode).toBe(0);
    const hostConfig = JSON.parse(inspected.stdout) as {
      ReadonlyRootfs: boolean;
      CapDrop: string[] | null;
      SecurityOpt: string[] | null;
      Memory: number;
      PidsLimit: number | null;
    };
    expect(hostConfig.ReadonlyRootfs).toBe(true);
    expect(hostConfig.CapDrop).toContain("ALL");
    expect(hostConfig.SecurityOpt).toContain("no-new-privileges");
    expect(hostConfig.Memory).toBeGreaterThan(0);
    expect(hostConfig.PidsLimit).toBeGreaterThan(0);

    const uid = await runDocker({}, ["exec", namesA.proxy, "id", "-u"]);
    expect(uid.exitCode).toBe(0);
    expect(Number(uid.stdout.trim())).not.toBe(0);
  });

  it("allows https to an allowlisted domain and denies one outside the allowlist", async () => {
    const allowed = await curl(runA, ["-x", proxyUrlA, "https://example.com", "-o", "/dev/null", "-w", "%{http_code}"]);
    expect(allowed.stdout.trim()).toBe("200");

    const denied = await curl(runA, ["-x", proxyUrlA, "https://example.org", "-o", "/dev/null", "-w", "%{http_code}"]);
    expect(["000", "403"]).toContain(denied.stdout.trim());
  });

  it("denies plain HTTP through the proxy", async () => {
    const plain = await curl(runA, ["-x", proxyUrlA, "http://example.com/", "-o", "/dev/null", "-w", "%{http_code}"]);
    expect(plain.stdout.trim()).toBe("403");
  });

  it("answers CONNECT with 403 for IP literals, private and metadata addresses, non-443 ports, the proxy itself, and a rebinding name", async () => {
    const targets = [
      "example.com:443",
      "1.1.1.1:443",
      "[2606:4700:4700::1111]:443",
      "16843009:443",
      "0x1010101:443",
      "169.254.169.254:443",
      "10.0.0.1:443",
      "127.0.0.1:443",
      `${proxyIpA}:443`,
      `${namesA.proxy}:443`,
      "example.com:8443",
      "localtest.me:443",
    ];
    const probes = await probeConnect(runA, proxyUrlA, targets);
    const byTarget = new Map(probes.map((probe) => [probe.target, probe.status]));

    expect(byTarget.get("example.com:443")).toBe("200");
    for (const target of targets.slice(1)) {
      expect(byTarget.get(target), target).toBe("403");
    }
  });

  it("completes IP-literal denial in under three seconds", async () => {
    const ipLiterals = [
      "1.1.1.1:443",
      "[2606:4700:4700::1111]:443",
      "16843009:443",
      "0x1010101:443",
      "169.254.169.254:443",
      "10.0.0.1:443",
      "127.0.0.1:443",
      `${proxyIpA}:443`,
    ];
    const probes = await probeConnect(runA, proxyUrlA, ipLiterals);

    for (const probe of probes) {
      expect(probe.elapsedMs, probe.target).toBeLessThan(LATENCY_LIMIT_MS);
    }
  });

  it("cannot reach the internet directly, and cannot resolve external names", async () => {
    const direct = await curl(runA, ["--max-time", "8", "-o", "/dev/null", "https://example.com"]);
    expect(direct.exitCode).not.toBe(0);

    const dns = await runDocker({}, [
      "run", "--rm", "--network", namesA.network,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", "getent", PROXY_IMAGE, "hosts", "example.com",
    ]);
    expect(dns.exitCode).not.toBe(0);
  });

  it("does not let one run reach another run's proxy", async () => {
    const ipProbe = await runDocker({}, [
      "run", "--rm", "--network", namesA.network,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", "timeout", PROXY_IMAGE, "5", "bash", "-c", `exec 3<>/dev/tcp/${proxyIpB}/3128`,
    ]);
    expect(ipProbe.exitCode).not.toBe(0);

    const nameProbe = await runDocker({}, [
      "run", "--rm", "--network", namesA.network,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", "getent", PROXY_IMAGE, "hosts", namesB.proxy,
    ]);
    expect(nameProbe.exitCode).not.toBe(0);
  });

  // Runs last: it replaces run A's proxy with a different stage's allowlist, which the earlier
  // tests do not expect. Each stage's list is a separate fixture, so the two lists must differ.
  it("switches the allowlist per stage: the deps list and the agent list allow different hosts", async () => {
    const depsBefore = await curl(runA, ["-x", proxyUrlA, "https://example.com", "-o", "/dev/null", "-w", "%{http_code}"]);
    expect(depsBefore.stdout.trim()).toBe("200");

    const agent = await egressA.startProxy(runA, "agent", ["example.org"]);
    const allowedNow = await curl(runA, ["-x", agent.proxyUrl, "https://example.org", "-o", "/dev/null", "-w", "%{http_code}"]);
    expect(allowedNow.stdout.trim()).toBe("200");
    const deniedNow = await curl(runA, ["-x", agent.proxyUrl, "https://example.com", "-o", "/dev/null", "-w", "%{http_code}"]);
    expect(["000", "403"]).toContain(deniedNow.stdout.trim());
  });

  // Not run: example.com does not redirect https to an off-list host, and no other harmless
  // allowed host with a known redirect was chosen (no outside fixture is used). See the
  // verification document, 未確認.
  it.todo("refuses a redirect from an allowed https host to an off-list host (未確認: no harmless redirecting fixture)");
});

async function curl(run: string, args: readonly string[]) {
  const network = runResourceNames(run).network;
  return runDocker({}, [
    "run", "--rm", "--network", network,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--entrypoint", "curl", PROXY_IMAGE,
    "-sS", "--max-time", "20", ...args,
  ]);
}

async function probeConnect(run: string, proxyUrl: string, targets: readonly string[]): Promise<ProbeResult[]> {
  const network = runResourceNames(run).network;
  const proxyHost = proxyUrl.replace(/^http:\/\//, "").replace(/:3128$/, "");
  const quoted = targets.map((target) => `'${target}'`).join(" ");
  const script = [
    `probe() {`,
    `  local target="$1" start end status`,
    `  start=$(date +%s%N)`,
    `  if ! exec 3<>/dev/tcp/${proxyHost}/3128 2>/dev/null; then echo "$target|no-connect|0"; return; fi`,
    `  printf 'CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n' "$target" "$target" >&3`,
    `  read -t 10 -r status <&3 || status="no-response"`,
    `  exec 3>&-`,
    `  end=$(date +%s%N)`,
    `  status=$(printf '%s' "$status" | tr -d '\\r')`,
    `  echo "$target|$status|$(( (end-start)/1000000 ))"`,
    `}`,
    `for t in ${quoted}; do probe "$t"; done`,
  ].join("\n");
  const result = await runDocker({}, [
    "run", "--rm", "--network", network,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--entrypoint", "bash", PROXY_IMAGE, "-c", script,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim().split("\n").map((line) => {
    const [target = "", status = "", elapsed = "0"] = line.split("|");
    const code = /HTTP\/1\.[01] (\d{3})/.exec(status)?.[1] ?? status;
    return { target, status: code, elapsedMs: Number(elapsed) };
  });
}

async function ipOn(container: string, network: string): Promise<string> {
  const result = await runDocker({}, [
    "inspect", "--format", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, container,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
}
