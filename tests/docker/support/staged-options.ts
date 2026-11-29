import { execFileSync } from "node:child_process";
import type { StagedRunnerOptions } from "../../../packages/platform-docker/src/index.js";

// Staged-run options for the boundary cases. Kept free of vitest so that a child process (see
// crash-child.ts) can import it. Every value is fictional.

export const HOSTILE_IMAGE = "aidd-autopilot-runner:hostile-claude-test";
/** The agent stage's allowlist in these tests. example.com stands in for a real model API host. */
export const TEST_ALLOWED_HOST = "example.com";
const PROXY_IMAGE = "aidd-autopilot-proxy:latest";
const RUNTIME = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();

export interface StagedOptionsInput {
  fixture: { remote: string };
  artifactRoot: string;
  modelToken: string;
  runnerGitHubToken: string;
  agentAllowlist?: string[];
  commandRunner?: CommandRunner;
  environment?: NodeJS.ProcessEnv;
}

/**
 * Options for a staged run. The publish target is the fixture's local bare repository (test-only).
 * The agent allowlist is example.com unless a case needs another test host.
 */
export function stagedOptions(input: StagedOptionsInput): StagedRunnerOptions {
  return {
    image: HOSTILE_IMAGE,
    proxyImage: PROXY_IMAGE,
    runtime: RUNTIME,
    artifactRoot: input.artifactRoot,
    egress: { deps: ["registry.npmjs.org"], agent: input.agentAllowlist ?? [TEST_ALLOWED_HOST], publish: ["github.com"] },
    limits: {
      cpus: 1,
      memory: "1g",
      pidsLimit: 256,
      workspaceSize: "256m",
      tmpSize: "64m",
      outputSize: "768m",
      maxArtifactBytes: 16 * 1024 * 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      maxArtifactFiles: 100,
      ingestTimeoutSeconds: 60,
    },
    modelToken: input.modelToken,
    modelEnvironmentName: "CLAUDE_CODE_OAUTH_TOKEN",
    runnerGitHubCredential: async () => ({ token: input.runnerGitHubToken, expires_at: "2099-01-01T00:00:00Z" }),
    revokeRunnerGitHubCredential: async () => undefined,
    testing: { localPublishRemote: input.fixture.remote },
    ...(input.commandRunner === undefined ? {} : { commandRunner: input.commandRunner }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
  };
}

