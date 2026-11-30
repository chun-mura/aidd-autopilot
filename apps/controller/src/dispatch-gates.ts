import type { HostResources } from "@aidd-autopilot/platform-docker";
import {
  LEGACY_PULL_REQUEST_BASE,
  type PullRequestPolicySource,
  type RepositoryConfigLoader,
  type RepositoryConfigResolution,
  type RunRecord,
} from "@aidd-autopilot/core";
import {
  assertAllowlistEgress,
  assertContainerRuntimeAvailable,
  assertGitHubAppKeyUsable,
  assertHostCapacity,
  assertImageDigests,
  assertModelDataPolicy,
  assertOutputSize,
  type ControllerConfig,
} from "./config.js";
import { isUnfinished, readEmergencyStop } from "./emergency-stop.js";
import type { RefusedGate } from "./status-report.js";

export interface DispatchGate {
  name: string;
  /** Throws with the refusal message when the gate does not pass. */
  check: () => Promise<void>;
}

/**
 * The dispatch gates that need no network or git access, in the order a tick checks them. `tick` runs
 * them before it dispatches, and `status` runs them to show which gate refuses, so both read the same checks.
 */
export function localDispatchGates(input: {
  config: ControllerConfig;
  verifyImages: (config: ControllerConfig) => Promise<void>;
  hostResources: (config: ControllerConfig) => Promise<HostResources>;
}): DispatchGate[] {
  const { config, verifyImages, hostResources } = input;
  return [
    {
      name: "emergency_stop",
      check: async () => {
        const stop = await readEmergencyStop(config.dataDirectory);
        if (stop !== undefined) {
          throw new Error(`Dispatch refused: an emergency stop is active since ${stop.stopped_at} (${stop.reason}). Run "controller resume" after cleanup.`);
        }
      },
    },
    { name: "egress", check: async () => assertAllowlistEgress(config) },
    { name: "image_digests", check: async () => assertImageDigests(config) },
    { name: "output_size", check: async () => assertOutputSize(config) },
    ...config.repositories.map((repository) => ({
      name: `model_data_policy:${repository}`,
      check: async () => assertModelDataPolicy(config, repository),
    })),
    { name: "github_app_key", check: () => assertGitHubAppKeyUsable(config.githubApp.privateKeyPath) },
    { name: "container_runtime", check: () => assertContainerRuntimeAvailable(config.containerRuntime) },
    { name: "image_pins", check: () => verifyImages(config) },
    { name: "host_capacity", check: async () => assertHostCapacity(config, await hostResources(config)) },
  ];
}

/** Runs the gates in order and reports the first one that refuses, or undefined when all pass. */
export async function firstRefusedGate(gates: readonly DispatchGate[]): Promise<RefusedGate | undefined> {
  for (const gate of gates) {
    try {
      await gate.check();
    } catch (error: unknown) {
      return { gate: gate.name, message: error instanceof Error ? error.message : String(error) };
    }
  }
  return undefined;
}

export interface DispatchGateInput {
  config: ControllerConfig;
  verifyImages: (config: ControllerConfig) => Promise<void>;
  /** What Docker offers, for the host_capacity gate. */
  hostResources: (config: ControllerConfig) => Promise<HostResources>;
  /** Refuses a workspace whose origin is not the configured repository. Local git only, no network. */
  verifyWorkspace: (directory: string, repository: string) => Promise<void>;
  repositoryConfigs: RepositoryConfigLoader;
  pullRequestPolicy: PullRequestPolicySource;
  /** Read after the repository configs load: every retry_wait run's pinned base branch is gated too. */
  readRecords: () => Promise<readonly RunRecord[]>;
}

/**
 * - `ok` / `ng`: the gate passed or refused.
 * - `skip`: not checked, because `--offline` was asked for or a gate it depends on refused.
 * - `warn`: does not refuse dispatch as a whole (an invalid repository config blocks only that repository's Issues).
 */
export type GateStatus = "ok" | "ng" | "skip" | "warn";

export interface GateResult {
  name: string;
  status: GateStatus;
  message?: string;
}

/**
 * Throws the first refusal, in the order the gates are listed. `tick` and `dry-run` call this right
 * before dispatch; `doctor` calls `evaluateDispatchGates`, which walks the same list without stopping.
 */
export async function assertDispatchGates(input: DispatchGateInput): Promise<void> {
  await walkDispatchGates(input, { stopAtRefusal: true, offline: false });
}

/** Every production dispatch gate with its outcome. `offline` skips the gates that call GitHub. */
export function evaluateDispatchGates(input: DispatchGateInput, options: { offline?: boolean } = {}): Promise<GateResult[]> {
  return walkDispatchGates(input, { stopAtRefusal: false, offline: options.offline === true });
}

async function walkDispatchGates(input: DispatchGateInput, mode: { stopAtRefusal: boolean; offline: boolean }): Promise<GateResult[]> {
  const { config } = input;
  const results: GateResult[] = [];
  // Gates in one group run together; the first refusal in list order is the one reported or thrown.
  const runGroup = async (gates: readonly DispatchGate[]): Promise<boolean> => {
    const settled = await Promise.allSettled(gates.map((gate) => gate.check()));
    let passed = true;
    for (const [index, outcome] of settled.entries()) {
      const name = gates[index]!.name;
      if (outcome.status === "fulfilled") {
        results.push({ name, status: "ok" });
        continue;
      }
      if (mode.stopAtRefusal) throw outcome.reason;
      results.push({ name, status: "ng", message: messageOf(outcome.reason) });
      passed = false;
    }
    return passed;
  };
  const skip = (name: string, message: string): void => { results.push({ name, status: "skip", message }); };

  for (const gate of localDispatchGates(input)) await runGroup([gate]);
  await runGroup(config.repositories.map((repository) => ({
    name: `workspace:${repository}`,
    check: () => input.verifyWorkspace(config.repositoryWorkspaces[repository]!, repository),
  })));
  if (mode.offline) {
    skip("repository_config", "offline");
    skip("pull_request_required", "offline");
    return results;
  }

  let resolutions: ReadonlyMap<string, RepositoryConfigResolution> | undefined;
  await runGroup([{
    name: "repository_config",
    check: async () => {
      const loaded = await input.repositoryConfigs.load();
      for (const repository of config.repositories) {
        if (loaded.get(repository) === undefined) throw new Error(`Dispatch refused: no repository configuration was loaded for ${repository}`);
      }
      resolutions = loaded;
    },
  }]);
  if (resolutions === undefined) {
    skip("pull_request_required", "the repository configuration did not load, so the base branches are unknown");
    return results;
  }

  // A retried run publishes to its pinned base branch, so that branch is gated too, even if its repository's config is invalid now.
  const targets = new Map<string, { repository: string; branch: string }>();
  const addTarget = (repository: string, branch: string): void => { targets.set(JSON.stringify([repository, branch]), { repository, branch }); };
  for (const repository of config.repositories) {
    const resolution = resolutions.get(repository)!;
    // An invalid config blocks that repository's Issues at dispatch; it has no base branch of its own to check.
    if (resolution.ok) addTarget(repository, resolution.base_branch);
    else results.push({ name: `repository_config:${repository}`, status: "warn", message: `.aidd/autopilot.json is invalid, so its Issues are blocked: ${resolution.errors.join("; ")}` });
  }
  let records: readonly RunRecord[] = [];
  await runGroup([{ name: "run_records", check: async () => { records = await input.readRecords(); } }]);
  for (const record of records) {
    // An unfinished follow-up pushes to a pull request whose base it pinned at dispatch; that base is gated like a retry's.
    const unfinishedFollowUp = record.kind === "follow_up" && isUnfinished(record);
    if ((record.state === "retry_wait" || unfinishedFollowUp) && record.request !== undefined) {
      addTarget(record.request.task.repository, record.request.workspace.base_branch ?? LEGACY_PULL_REQUEST_BASE);
    }
  }
  await runGroup([...targets.values()].map(({ repository, branch }) => ({
    name: `pull_request_required:${repository}@${branch}`,
    check: () => input.pullRequestPolicy.assertPullRequestRequired(repository, branch),
  })));
  return results;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
