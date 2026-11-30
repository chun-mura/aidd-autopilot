import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

it.each([["init", "--force"], ["doctor", "--offline"]])("routes %s to the same built Node entrypoint", async (command, flag) => {
  const directory = await mkdtemp(join(tmpdir(), "aidd-controller-bin-"));
  temporaryDirectories.push(directory);
  const log = join(directory, "node.log");
  const node = join(directory, "node");
  await writeFile(node, `#!/bin/sh\nprintf '%s\\n' "$*" > "$AIDD_NODE_LOG"\n`);
  await chmod(node, 0o755);

  const result = await execute(resolve("bin/aidd-autopilot"), [command!, flag!], {
    ...process.env,
    PATH: `${directory}:${process.env.PATH ?? ""}`,
    AIDD_NODE_LOG: log,
  });

  expect(result.code).toBe(0);
  expect(await readFile(log, "utf8")).toMatch(new RegExp(`apps/controller/dist/main\\.js ${command} ${flag}\n$`));
});

it("ships only the modular production execution path", async () => {
  const result = await execute(resolve("bin/aidd-autopilot"), ["legacy", "status"], process.env);

  expect(result.code).toBe(2);
  expect(result.stderr).toContain("aidd-autopilot controller <command>");
  await expect(stat(resolve("legacy"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(resolve("image/Dockerfile.legacy"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("routes current operator documentation only through the modular controller", async () => {
  for (const path of ["README.md", "CLAUDE.md", "docs/e2e-smoke.md"]) {
    const contents = await readFile(resolve(path), "utf8");
    expect(contents).not.toMatch(/aidd-autopilot legacy|legacy-config|verify-cutover|Dockerfile\.legacy|legacy\/tests/);
    expect(contents).not.toMatch(/aidd-autopilot poll|aidd-autopilot run|bats tests\/|usage\.json|~\/\.aidd-autopilot\/(?:logs|state)\//);
  }
});

function execute(file: string, arguments_: string[], environment: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile(file, arguments_, { env: environment }, (error, _stdout, stderr) => {
      done({ code: typeof error?.code === "number" ? error.code : error === null ? 0 : 1, stderr });
    });
  });
}
