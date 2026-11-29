import {
  RUN_ID_LABEL,
  runDocker,
  runResourceNames,
  type DockerOptions,
  type RunStage,
} from "./run-resources.js";

const SQUID_PORT = 3128;
const DOMAIN_PATTERN = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const STAGE_LABEL = "dev.aidd-autopilot.stage";

export interface ProxyLimits {
  memory: string;
  cpus: string;
  pidsLimit: number;
}

export interface RunEgressOptions extends DockerOptions {
  /** Image built from image/proxy. Must run as a non-root user. */
  image: string;
  limits?: Partial<ProxyLimits>;
  /** Upper bound for squid to start accepting connections. */
  readinessTimeoutMs?: number;
  readinessIntervalMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface StartedProxy {
  networkName: string;
  proxyUrl: string;
}

/** The limits every run's proxy gets. Exported so the host capacity check counts the same values. */
export const DEFAULT_PROXY_LIMITS: ProxyLimits = { memory: "256m", cpus: "1", pidsLimit: 128 };
const DEFAULT_READINESS_TIMEOUT_MS = 15_000;
const DEFAULT_READINESS_INTERVAL_MS = 250;

/**
 * Per-run egress: one internal network and one squid proxy per run, with the
 * proxy reachable only from that run's network. Each stage gets a fresh proxy
 * so its allowlist is fixed at start time and never mixes with another stage.
 */
export class RunEgress {
  private readonly limits: ProxyLimits;
  private readonly readinessTimeoutMs: number;
  private readonly readinessIntervalMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(private readonly options: RunEgressOptions) {
    this.limits = { ...DEFAULT_PROXY_LIMITS, ...options.limits };
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.readinessIntervalMs = options.readinessIntervalMs ?? DEFAULT_READINESS_INTERVAL_MS;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  async ensureNetwork(runId: string): Promise<string> {
    const { network } = runResourceNames(runId);
    const inspected = await this.docker(["network", "inspect", "--format", "{{.Internal}}", network]);
    if (inspected.exitCode === 0) {
      if (inspected.stdout.trim() !== "true") throw new Error("Existing run network is not internal");
      return network;
    }
    const created = await this.docker([
      "network", "create", "--internal", "--label", `${RUN_ID_LABEL}=${runId}`, network,
    ]);
    if (created.exitCode !== 0) throw new Error("Failed to create internal run network");
    return network;
  }

  async startProxy(runId: string, stage: RunStage, domains: readonly string[]): Promise<StartedProxy> {
    const names = runResourceNames(runId);
    const allowlist = normalizeDomains(domains);

    // Replacing a previous proxy is the normal path for a stage change. Its
    // absence is not an error, so the result is intentionally not checked.
    await this.docker(["rm", "-f", names.proxy]);

    this.requireSuccess(await this.docker([
      "run", "-d",
      "--name", names.proxy,
      "--label", `${RUN_ID_LABEL}=${runId}`,
      "--label", `${STAGE_LABEL}=${stage}`,
      "--memory", this.limits.memory,
      "--cpus", this.limits.cpus,
      "--pids-limit", String(this.limits.pidsLimit),
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m",
      "--tmpfs", "/var/spool/squid:rw,noexec,nosuid,size=16m",
      "--tmpfs", "/var/log/squid:rw,noexec,nosuid,size=16m",
      "--tmpfs", "/run:rw,noexec,nosuid,size=4m",
      "-e", `AP_EGRESS_DOMAINS=${allowlist.join(" ")}`,
      this.options.image,
    ]), "start egress proxy");

    // The proxy joins the run network after it starts. Its default-bridge
    // address keeps outbound access; the run network is the only way in.
    this.requireSuccess(
      await this.docker(["network", "connect", names.network, names.proxy]),
      "connect egress proxy to run network",
    );

    await this.waitUntilListening(names.proxy);
    return { networkName: names.network, proxyUrl: `http://${names.proxy}:${SQUID_PORT}` };
  }

  /**
   * The current proxy's access log, read before stopProxy removes the container. A non-zero exit is returned,
   * not thrown: the command runner exits non-zero when the output passes its cap, and the caller keeps what was read.
   */
  async readAccessLog(runId: string): Promise<{ exitCode: number; stdout: string }> {
    const logs = await this.docker(["logs", runResourceNames(runId).proxy]);
    return { exitCode: logs.exitCode, stdout: logs.stdout };
  }

  async stopProxy(runId: string): Promise<void> {
    await this.docker(["rm", "-f", runResourceNames(runId).proxy]);
  }

  private async waitUntilListening(proxy: string): Promise<void> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    for (;;) {
      const probe = await this.docker([
        "exec", proxy, "bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${SQUID_PORT}`,
      ]);
      if (probe.exitCode === 0) return;
      // A proxy that already exited (for example on a squid config error) will never listen, so
      // report its exit code now instead of waiting out the timeout with no reason.
      await this.assertStillRunning(proxy);
      if (Date.now() >= deadline) throw new Error("Egress proxy did not become ready");
      await this.sleep(this.readinessIntervalMs);
    }
  }

  private async assertStillRunning(proxy: string): Promise<void> {
    const inspected = await this.docker(["inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", proxy]);
    if (inspected.exitCode !== 0) throw new Error("Egress proxy is no longer present during startup");
    const [status, exitCode] = inspected.stdout.trim().split(" ");
    if (status === "exited" || status === "dead") {
      const code = /^\d+$/.test(exitCode ?? "") ? exitCode : "unknown";
      throw new Error(`Egress proxy exited during startup (exit ${code})`);
    }
  }

  private docker(arguments_: readonly string[]) {
    return runDocker(this.options, arguments_);
  }

  private requireSuccess(result: { exitCode: number }, operation: string): void {
    if (result.exitCode !== 0) throw new Error(`Failed to ${operation}`);
  }
}

function normalizeDomains(domains: readonly string[]): string[] {
  const normalized = [...new Set(domains.map((domain) => domain.toLowerCase()))].sort();
  if (normalized.length === 0) throw new Error("At least one egress domain is required");
  if (!normalized.every((domain) => DOMAIN_PATTERN.test(domain))) {
    throw new Error("Egress allowlist contains an invalid domain");
  }
  return normalized;
}
