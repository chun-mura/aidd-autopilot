import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("launchd installation", () => {
  it("renders the installer's PATH into the plist environment", async () => {
    const { home, stubs, log } = await installerFixture();
    const installPath = `${stubs}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`;

    const result = await install({ home, stubs, log, PATH: installPath });

    expect(result.code).toBe(0);
    const plist = await readFile(join(home, "Library", "LaunchAgents", "com.aidd-autopilot.watcher.plist"), "utf8");
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    // The run workers the tick starts must outlive it.
    expect(plist).toContain("<key>AbandonProcessGroup</key><true/>");
    expect(plist).toContain(`<key>PATH</key><string>${installPath}</string>`);
    expect(plist).not.toContain("__PATH__");
    expect(await readFile(log, "utf8")).toMatch(/^load /m);
  });

  it("refuses to render a PATH with relative entries and writes no plist", async () => {
    const { home, stubs, log } = await installerFixture();

    const result = await install({ home, stubs, log, PATH: `${stubs}:${dirname(process.execPath)}:bin:/usr/bin:/bin` });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("PATH must contain only absolute directories");
    await expect(stat(join(home, "Library", "LaunchAgents", "com.aidd-autopilot.watcher.plist"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("escapes XML metacharacters in the rendered PATH", async () => {
    const { home, stubs, log } = await installerFixture();
    const installPath = `${stubs}:${dirname(process.execPath)}:/opt/a&b/bin:/usr/bin:/bin`;

    const result = await install({ home, stubs, log, PATH: installPath });

    expect(result.code).toBe(0);
    const plist = await readFile(join(home, "Library", "LaunchAgents", "com.aidd-autopilot.watcher.plist"), "utf8");
    expect(plist).toContain("<string>" + installPath.replaceAll("&", "&amp;") + "</string>");
  });
});

async function installerFixture(): Promise<{ home: string; stubs: string; log: string }> {
  const root = await mkdtemp(join(tmpdir(), "aidd-launchd-install-"));
  temporaryDirectories.push(root);
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  await mkdir(home, { recursive: true });
  await mkdir(stubs, { recursive: true });
  const log = join(root, "launchctl.log");
  const launchctl = join(stubs, "launchctl");
  await writeFile(launchctl, `#!/bin/sh\necho "$@" >> "${log}"\n`);
  await chmod(launchctl, 0o755);
  return { home, stubs, log };
}

function install(options: { home: string; stubs: string; log: string; PATH: string }): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile("bash", [resolve("scripts/install-launchd.sh")], {
      env: {
        HOME: options.home,
        AP_HOME: join(options.home, ".aidd-autopilot"),
        PATH: options.PATH,
      },
    }, (error, _stdout, stderr) => {
      done({ code: typeof error?.code === "number" ? error.code : error === null ? 0 : 1, stderr });
    });
  });
}
