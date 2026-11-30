import { join } from "node:path";
import type { ControllerConfig } from "./config.js";
import type { GateResult } from "./dispatch-gates.js";

export type DoctorStatus = "OK" | "NG" | "SKIP" | "WARN";

export interface DoctorItem {
  name: string;
  status: DoctorStatus;
  detail?: string;
  hint?: string;
}

/**
 * What `doctor` checks with. The dispatch gates come in through `dispatchGates`, which is the same gate
 * walk `tick` runs (`evaluateDispatchGates`), so doctor holds no judgement of its own about a gate.
 */
export interface DoctorEnvironment {
  offline: boolean;
  platform: NodeJS.Platform;
  homeDirectory: string;
  xdgConfigHome: string | undefined;
  nodeVersion: string;
  /** Runs a prerequisite tool and resolves with its stdout. Rejects when the tool is missing or fails. */
  probe: (command: string, arguments_: readonly string[]) => Promise<string>;
  /** Reads a text file, or resolves undefined when it does not exist. */
  readText: (path: string) => Promise<string | undefined>;
  loadConfig: () => Promise<ControllerConfig>;
  ensureDataDirectory: (directory: string) => Promise<void>;
  dispatchGates: (config: ControllerConfig, offline: boolean) => Promise<GateResult[]>;
  /** Mints (and revokes) one controller installation token for the owner. Resolves with a note, never with the token. */
  mintToken: (config: ControllerConfig, owner: string) => Promise<string>;
}

const MINIMUM_NODE_MAJOR = 22;
const LAUNCHD_PLIST = "Library/LaunchAgents/com.aidd-autopilot.watcher.plist";
const SYSTEMD_TIMER = "aidd-autopilot-watcher.timer";
const SYSTEMD_SERVICE = "aidd-autopilot-watcher.service";
/**
 * Run workers outlive the tick that starts them only with these unit settings (added with concurrent runs).
 * A unit installed before that kills the workers when the tick exits, so it must be installed again.
 */
const LAUNCHD_KEEPS_WORKERS = /<key>AbandonProcessGroup<\/key>\s*<true\/>/;
const SYSTEMD_KEEPS_WORKERS = /^KillMode=process$/m;

/** Every prerequisite and production dispatch gate, in the order an operator fixes them. */
export async function diagnose(environment: DoctorEnvironment): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const add = (name: string, status: DoctorStatus, detail?: string): void => {
    const hint = status === "NG" || status === "WARN" || (status === "SKIP" && OPTIONAL_TOOLS.has(name)) ? hintFor(name, detail ?? "") : undefined;
    items.push({ name, status, ...(detail === undefined ? {} : { detail }), ...(hint === undefined ? {} : { hint }) });
  };

  const nodeMajor = Number(/^v?(\d+)/.exec(environment.nodeVersion)?.[1] ?? "0");
  add("node", nodeMajor >= MINIMUM_NODE_MAJOR ? "OK" : "NG", environment.nodeVersion);
  for (const tool of TOOLS) {
    try {
      add(tool.name, "OK", firstLine(await environment.probe(tool.command, tool.arguments)));
    } catch {
      add(tool.name, OPTIONAL_TOOLS.has(tool.name) ? "SKIP" : "NG", OPTIONAL_TOOLS.has(tool.name) ? "not found (optional)" : "not found or not working");
    }
  }

  let config: ControllerConfig | undefined;
  try {
    config = await environment.loadConfig();
    add("config", "OK", `max_concurrent_runs=${config.maxConcurrentRuns}`);
  } catch (error: unknown) {
    add("config", "NG", messageOf(error));
  }

  if (config === undefined) {
    add("data_directory", "SKIP", "the config did not load");
    add("dispatch_gates", "SKIP", "the config did not load");
  } else {
    try {
      await environment.ensureDataDirectory(config.dataDirectory);
      add("data_directory", "OK", config.dataDirectory);
    } catch (error: unknown) {
      add("data_directory", "NG", messageOf(error));
    }
    let gates: GateResult[] = [];
    try {
      gates = await environment.dispatchGates(config, environment.offline);
    } catch (error: unknown) {
      add("dispatch_gates", "NG", messageOf(error));
    }
    for (const gate of gates) add(gate.name, GATE_STATUS[gate.status], gate.message);

    const keyUsable = gates.some((gate) => gate.name === "github_app_key" && gate.status === "ok");
    for (const owner of Object.keys(config.githubApp.installations).sort()) {
      const name = `github_app_token:${owner}`;
      if (environment.offline) add(name, "SKIP", "offline");
      else if (!keyUsable) add(name, "SKIP", "the GitHub App key is not usable");
      else {
        try {
          add(name, "OK", await environment.mintToken(config, owner));
        } catch (error: unknown) {
          add(name, "NG", messageOf(error));
        }
      }
    }
  }

  const service = await checkService(environment);
  add("service", service.status, service.detail);
  return items;
}

async function checkService(environment: Pick<DoctorEnvironment, "platform" | "homeDirectory" | "xdgConfigHome" | "readText">): Promise<{ status: DoctorStatus; detail: string }> {
  if (environment.platform === "darwin") {
    const plist = join(environment.homeDirectory, LAUNCHD_PLIST);
    const text = await environment.readText(plist);
    if (text === undefined) return { status: "WARN", detail: `not installed: ${plist}` };
    if (!LAUNCHD_KEEPS_WORKERS.test(text)) return { status: "WARN", detail: `outdated (no AbandonProcessGroup, so run workers die with the tick): ${plist}` };
    return { status: "OK", detail: plist };
  }
  if (environment.platform === "linux") {
    const directory = join(environment.xdgConfigHome ?? join(environment.homeDirectory, ".config"), "systemd", "user");
    const timer = join(directory, SYSTEMD_TIMER);
    const unit = join(directory, SYSTEMD_SERVICE);
    const service = await environment.readText(unit);
    if (await environment.readText(timer) === undefined || service === undefined) return { status: "WARN", detail: `not installed: ${timer}, ${unit}` };
    if (!SYSTEMD_KEEPS_WORKERS.test(service)) return { status: "WARN", detail: `outdated (no KillMode=process, so run workers die with the tick): ${unit}` };
    return { status: "OK", detail: unit };
  }
  return { status: "SKIP", detail: `no watcher installer for ${environment.platform}` };
}

/** Plain text, one line per item plus a fix line under each one that needs action. Known secrets are redacted. */
export function renderDoctor(items: readonly DoctorItem[], secrets: readonly string[] = []): string {
  const width = Math.max(...items.map((item) => item.name.length));
  const lines: string[] = [];
  for (const item of items) {
    lines.push(`${item.status.padEnd(4)} ${item.detail === undefined ? item.name : `${item.name.padEnd(width)}  ${item.detail}`}`);
    if (item.hint !== undefined) lines.push(`     fix: ${item.hint}`);
  }
  const count = (status: DoctorStatus) => items.filter((item) => item.status === status).length;
  lines.push("", `doctor: ${count("NG")} NG, ${count("WARN")} WARN, ${count("SKIP")} SKIP, ${count("OK")} OK`);
  return redact(`${lines.join("\n")}\n`, secrets);
}

export function doctorExitCode(items: readonly DoctorItem[]): number {
  return items.some((item) => item.status === "NG") ? 1 : 0;
}

const GATE_STATUS: Record<GateResult["status"], DoctorStatus> = { ok: "OK", ng: "NG", skip: "SKIP", warn: "WARN" };

const TOOLS = [
  { name: "git", command: "git", arguments: ["--version"] },
  { name: "docker", command: "docker", arguments: ["version", "--format", "{{.Server.Version}}"] },
  { name: "jq", command: "jq", arguments: ["--version"] },
  { name: "python3", command: "python3", arguments: ["--version"] },
  { name: "gh", command: "gh", arguments: ["--version"] },
] as const;

const OPTIONAL_TOOLS: ReadonlySet<string> = new Set(["gh"]);

const BUILD_IMAGES = "run AP_CONTROLLER_CONFIG=<config path> scripts/build-image.sh, then bin/aidd-autopilot controller verify-images";

/** The fix for an item, keyed by the part of its name before ":". */
function hintFor(name: string, detail: string): string | undefined {
  const [kind, subject] = name.split(/:(.*)/s);
  switch (kind) {
    case "node": return `install Node.js ${MINIMUM_NODE_MAJOR} or later`;
    case "git": return "install git";
    case "docker": return "install Docker Desktop or OrbStack, start it, and check that `docker version` reports a server";
    case "jq": return "install jq (scripts/build-image.sh writes the image digests into the config with it)";
    case "python3": return "install python3 (scripts/install-launchd.sh and scripts/install-systemd.sh use it)";
    case "gh": return "optional: install gh to work with Issues and pull requests from the terminal";
    case "config":
      if (/runner_image|proxy_image/.test(detail)) return BUILD_IMAGES;
      if (/valid JSON|regular file/.test(detail)) return "create the config with bin/aidd-autopilot init";
      return "fix the key named above (README: 設定項目), or recreate the config with bin/aidd-autopilot init --force";
    case "data_directory": return "use a real directory owned by you, with no symbolic link in its path and no group/other-writable ancestor";
    case "emergency_stop": return "find the cause, then run bin/aidd-autopilot controller resume";
    case "egress": return "set \"egress\": \"allowlist\" in the config";
    case "image_digests":
    case "image_pins": return BUILD_IMAGES;
    case "output_size": return "raise output_size, or lower max_bundle_bytes or max_artifact_bytes";
    case "model_data_policy": return `add repository_model_data_policies["${subject}"] with classification, approved_by, and approved_on (YYYY-MM-DD)`;
    case "github_app_key": return "point github_app.private_key_path at the App's RSA PEM key: a regular file you own, chmod 600";
    case "container_runtime": return "set container_runtime to the absolute path of docker (command -v docker)";
    case "workspace": return `clone ${subject} at repository_workspaces["${subject}"] with origin set to github.com/${subject}`;
    case "repository_config":
      if (subject !== undefined) return `fix .aidd/autopilot.json on the default branch of ${subject}`;
      return "check that the GitHub App is installed on the owner with Contents read, and that github.com is reachable";
    case "run_records": return "check that data_directory/production/runs is readable by you";
    case "pull_request_required": return `require a pull request on ${subject ?? "the base branch"} with a ruleset that has no bypass actors (README: 本番 dispatch の検査)`;
    case "github_app_token": return `check github_app.app_id and github_app.installations["${subject}"], and that the App is installed on ${subject} with the permissions in README (GitHub App), including Actions: Read; after adding a permission to the App, approve it on the ${subject} installation, or every tick fails to mint its token`;
    case "service": return "run scripts/install-launchd.sh (macOS) or scripts/install-systemd.sh (Linux) once doctor shows no NG; run it again after an update that changes the unit";
    case "host_capacity": return "lower max_concurrent_runs, container_cpus, or container_memory, or give Docker more CPUs and memory";
    default: return undefined;
  }
}

function redact(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) if (secret.length > 0) result = result.split(secret).join("[redacted]");
  return result;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
