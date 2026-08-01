import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

it("routes the production controller command to the built Node entrypoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aidd-controller-bin-"));
  temporaryDirectories.push(directory);
  const log = join(directory, "node.log");
  const node = join(directory, "node");
  await writeFile(node, `#!/bin/sh\nprintf '%s\\n' "$*" > "$AIDD_NODE_LOG"\n`);
  await chmod(node, 0o755);

  const result = await execute(resolve("bin/aidd-autopilot"), ["controller", "tick"], {
    ...process.env,
    PATH: `${directory}:${process.env.PATH ?? ""}`,
    AIDD_NODE_LOG: log,
  });

  expect(result.code).toBe(0);
  expect(await readFile(log, "utf8")).toMatch(/apps\/controller\/dist\/main\.js tick/);
});

it("uses a separately selected legacy config for the rollback command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aidd-controller-rollback-"));
  temporaryDirectories.push(directory);
  const legacyConfig = join(directory, "legacy-config.json");
  await writeFile(legacyConfig, `{"repos":["owner/repo"],"image":"sha256:${"a".repeat(64)}","github_token":"legacy-gh","anthropic_auth_mode":"oauth","anthropic_token":"legacy-model"}\n`, { mode: 0o600 });
  await chmod(legacyConfig, 0o600);

  const result = await execute(resolve("bin/aidd-autopilot"), ["legacy", "status"], {
    ...process.env,
    HOME: directory,
    AP_CONFIG: join(directory, "new-controller-config.json"),
    AIDD_AUTOPILOT_LEGACY_CONFIG: legacyConfig,
  });

  expect(result.code).toBe(0);
});

function execute(file: string, arguments_: string[], environment: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile(file, arguments_, { env: environment }, (error, _stdout, stderr) => {
      done({ code: typeof error?.code === "number" ? error.code : error === null ? 0 : 1, stderr });
    });
  });
}
