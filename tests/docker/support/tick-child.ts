// Child process for ops-stop-two-process.test.ts. It runs the production tick path (runCli, which takes
// the tick lock, runs the dispatch gates, and hands the run to an inline worker under its run lock) against a real runner on slow-claude.
// The test stops the run from a second process while this one holds the tick lock. The child writes its
// issue-port calls to reportPath on exit, because its IssueSource is in memory. Fake credentials only.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Controller, FileRunArtifacts, FileRunStore } from "../../../packages/core/src/index.js";
import { prepareBaseBundle, runCli } from "../../../apps/controller/src/main.js";
import { activeEmergencyStopMessage } from "../../../apps/controller/src/emergency-stop.js";
import { fixedRepositoryConfigs } from "../../../fixtures/repository-configs.js";
import { StagedDockerRunner } from "../../../packages/platform-docker/src/index.js";
import { DrillIssueSource, DRILL_POLICY, DRILL_SPLIT_MESSAGES, drillConfig, drillOptions, REPOSITORY, type DrillRepository } from "./ops.js";

interface ChildConfig {
  dataDirectory: string;
  artifactRoot: string;
  repository: DrillRepository;
  runnerImage: string;
  proxyImage: string;
  runId: string;
  branch: string;
  reportPath: string;
}

const config = JSON.parse(process.env.TICK_CHILD_CONFIG ?? "{}") as ChildConfig;
const issue = new DrillIssueSource({ provider: "github", repository: REPOSITORY, issue_number: 1 });
const stateDirectory = join(config.dataDirectory, "production", "runs");
const prepared = await prepareBaseBundle({
  repositoryDirectory: config.repository.source,
  remote: "upstream",
  repository: REPOSITORY,
  target: join(config.dataDirectory, "prepared", config.runId),
});
const runner = new StagedDockerRunner({
  ...drillOptions({ image: config.runnerImage, artifactRoot: config.artifactRoot, remote: config.repository.remote }),
  emergencyStopRequested: async () => await activeEmergencyStopMessage(config.dataDirectory) !== undefined,
});
const controller = new Controller({
  emergencyStop: () => activeEmergencyStopMessage(config.dataDirectory),
  issue,
  runner,
  store: new FileRunStore(stateDirectory),
  artifacts: new FileRunArtifacts(config.artifactRoot),
  workflow: { id: "aidd", version: "1" },
  runnerImageDigest: config.runnerImage,
  adapterVersions: { issue: "drill", runner: "drill" },
  limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
  workspace: (_task, id) => ({
    branch: config.branch,
    artifact_dir: join(config.artifactRoot, id),
    working_dir: prepared.directory,
  }),
  modelDataPolicy: () => DRILL_POLICY,
  splitMessages: DRILL_SPLIT_MESSAGES,
  createRunId: () => config.runId,
});

// The worker runs inline: this child is the tick and the worker that owns the run, holding both locks.
const exitCode = await runCli(["tick"], {
  workers: "inline",
  load: async () => ({ ...drillConfig(config.dataDirectory, config.repository, config.runnerImage), proxyImage: config.proxyImage }),
  compose: () => ({
    controller,
    repositoryConfigs: fixedRepositoryConfigs([REPOSITORY]),
    pullRequestPolicy: { assertPullRequestRequired: async () => undefined },
    stateDirectory,
  }),
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
});

await writeFile(config.reportPath, `${JSON.stringify({
  exitCode,
  calls: issue.calls,
  blocked: issue.blocked,
  pullRequests: issue.pullRequests,
})}\n`, { mode: 0o600 });
