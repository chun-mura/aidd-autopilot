// Child process for boundary-recovery.test.ts. It launches one staged run and then stays alive
// until the test kills it, which models a host controller that crashes mid-run. It takes its
// configuration from BOUNDARY_CHILD_CONFIG, a JSON object written by the test. The secrets in it are
// fictional. Nothing here is used outside the boundary tests.
import { StagedDockerRunner } from "../../../packages/platform-docker/src/index.js";
import { stagedOptions } from "./staged-options.js";

interface ChildConfig {
  remote: string;
  artifactRoot: string;
  requestPath: string;
  modelToken: string;
  runnerGitHubToken: string;
}

const config = JSON.parse(process.env.BOUNDARY_CHILD_CONFIG ?? "{}") as ChildConfig;
const launcher = new StagedDockerRunner(stagedOptions({
  fixture: { remote: config.remote },
  artifactRoot: config.artifactRoot,
  modelToken: config.modelToken,
  runnerGitHubToken: config.runnerGitHubToken,
}));

await launcher.launch(config.requestPath);
process.stdout.write("LAUNCHED\n");
// Keep the event loop alive: the run's pipeline is in this process, and it ends only when killed.
setInterval(() => undefined, 60_000);
