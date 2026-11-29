import type { HostResources } from "@aidd-autopilot/platform-docker";
import { assertContainerRuntimeAvailable, assertHostCapacity, assertProductionReleaseConfig, readGitHubAppPrivateKey, type ControllerConfig } from "./config.js";
import { readEmergencyStop } from "./emergency-stop.js";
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
    {
      name: "release_config",
      check: async () => {
        assertProductionReleaseConfig(config);
        // Dispatch fails closed on a bad key; recovery and cleanup ran before this gate and do not need it.
        try {
          await readGitHubAppPrivateKey(config.githubApp.privateKeyPath);
        } catch (error: unknown) {
          throw new Error(`Production dispatch refused: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      },
    },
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
