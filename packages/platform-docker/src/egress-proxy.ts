import type { CommandRunner, EgressBinding } from "./docker-launcher.js";
import { dockerHostEnvironment, ExecFileCommandRunner } from "./docker-launcher.js";

const NETWORK_NAME = "aidd-autopilot-egress";
const PROXY_NAME = "aidd-autopilot-proxy";

export interface EgressProxyOptions {
  domains: readonly string[];
  image: string;
  commandRunner?: CommandRunner;
  environment?: NodeJS.ProcessEnv;
  runtime?: string;
}

export class EgressProxy implements EgressBinding {
  private readonly commandRunner: CommandRunner;
  private readonly runtime: string;
  private readonly domains: string;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(private readonly options: EgressProxyOptions) {
    if (options.domains.length === 0) throw new Error("At least one egress domain is required");
    const domains = [...new Set(options.domains)].sort();
    if (!domains.every(isDomain)) throw new Error("Egress allowlist contains an invalid domain");
    this.domains = domains.join(" ");
    this.commandRunner = options.commandRunner ?? new ExecFileCommandRunner();
    this.runtime = options.runtime ?? "docker";
    this.environment = options.environment ?? process.env;
  }

  async ensure(): Promise<void> {
    const network = await this.run(["network", "inspect", "--format", "{{.Internal}}", NETWORK_NAME]);
    if (network.exitCode !== 0) {
      this.requireSuccess(await this.run(["network", "create", "--internal", NETWORK_NAME]), "create internal Docker network");
    } else if (network.stdout.trim() !== "true") {
      throw new Error("Existing egress network is not internal");
    }

    const inspected = await this.run([
      "inspect",
      "--format",
      "{{println .State.Running}}{{println (printf \"image=%s\" .Config.Image)}}{{println (printf \"image_id=%s\" .Image)}}{{println (printf \"privileged=%t\" .HostConfig.Privileged)}}{{range .HostConfig.CapDrop}}{{println (printf \"cap_drop=%s\" .)}}{{end}}{{range .HostConfig.SecurityOpt}}{{println (printf \"security_opt=%s\" .)}}{{end}}{{range $name, $_ := .NetworkSettings.Networks}}{{println (printf \"network=%s\" $name)}}{{end}}{{range .Config.Env}}{{println .}}{{end}}",
      PROXY_NAME,
    ]);
    if (inspected.exitCode === 0) {
      const intendedImage = await this.run(["image", "inspect", "--format", "{{.Id}}", this.options.image]);
      if (
        intendedImage.exitCode === 0
        && proxyMatches(inspected.stdout, this.domains, intendedImage.stdout.trim())
      ) return;
    }
    if (inspected.exitCode === 0) {
      this.requireSuccess(await this.run(["rm", "-f", PROXY_NAME]), "replace stale egress proxy");
    }

    this.requireSuccess(await this.run([
      "run",
      "-d",
      "--name",
      PROXY_NAME,
      "--restart",
      "unless-stopped",
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "ALL",
      "-e",
      `AP_EGRESS_DOMAINS=${this.domains}`,
      this.options.image,
    ]), "start egress proxy");
    this.requireSuccess(await this.run(["network", "connect", NETWORK_NAME, PROXY_NAME]), "connect egress proxy");
  }

  private run(arguments_: readonly string[]) {
    return this.commandRunner.run({
      command: this.runtime,
      arguments: arguments_,
      environment: dockerHostEnvironment(this.environment),
    });
  }

  private requireSuccess(result: { exitCode: number }, operation: string): void {
    if (result.exitCode !== 0) throw new Error(`Failed to ${operation}`);
  }
}

function isDomain(value: string): boolean {
  return /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value);
}

function proxyMatches(output: string, domains: string, imageId: string): boolean {
  const lines = output.trim().split("\n");
  return lines[0] === "true"
    && lines.includes(`image_id=${imageId}`)
    && lines.includes("privileged=false")
    && lines.includes("cap_drop=ALL")
    && lines.includes("security_opt=no-new-privileges")
    && lines.includes(`network=${NETWORK_NAME}`)
    && lines.includes(`AP_EGRESS_DOMAINS=${domains}`);
}
