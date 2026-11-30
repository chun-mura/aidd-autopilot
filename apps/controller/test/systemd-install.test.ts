import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("systemd installation", () => {
  it("renders the service with the installer's PATH and enables the timer", async () => {
    const { home, stubs, log } = await installerFixture();
    const installPath = `${stubs}:${dirname(process.execPath)}:/usr/bin:/bin`;

    const result = await install({ home, stubs, log, PATH: installPath });

    expect(result.code).toBe(0);
    const unitDirectory = join(home, ".config", "systemd", "user");
    const service = await readFile(join(unitDirectory, "aidd-autopilot-watcher.service"), "utf8");
    expect(service).toContain(`Environment="PATH=${installPath}"`);
    expect(service).toContain(`ExecStart="${process.execPath}" "${resolve(".")}/apps/controller/dist/main.js" "tick"`);
    expect(service).not.toContain("__");
    // The run workers the tick starts must outlive it.
    expect(service).toContain("KillMode=process");
    expect(await readFile(join(unitDirectory, "aidd-autopilot-watcher.timer"), "utf8")).toContain("OnUnitActiveSec=60s");
    expect((await readFile(log, "utf8")).split("\n")).toEqual(expect.arrayContaining([
      "--user daemon-reload",
      "--user enable --now aidd-autopilot-watcher.timer",
      "--user restart aidd-autopilot-watcher.timer",
    ]));
  });

  it("refuses a PATH with relative entries and writes no unit", async () => {
    const { home, stubs, log } = await installerFixture();

    const result = await install({ home, stubs, log, PATH: `${stubs}:${dirname(process.execPath)}:bin:/usr/bin:/bin` });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("PATH must contain only absolute directories");
    await expect(stat(join(home, ".config", "systemd", "user", "aidd-autopilot-watcher.service"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("escapes systemd specifiers and quotes in the rendered PATH", async () => {
    const { home, stubs, log } = await installerFixture();
    const installPath = `${stubs}:${dirname(process.execPath)}:/opt/a%b"c/bin:/usr/bin:/bin`;

    const result = await install({ home, stubs, log, PATH: installPath });

    expect(result.code).toBe(0);
    const service = await readFile(join(home, ".config", "systemd", "user", "aidd-autopilot-watcher.service"), "utf8");
    expect(service).toContain(`Environment="PATH=${installPath.replaceAll("%", "%%").replaceAll("\"", "\\\"")}"`);
  });

  it("doubles $ in ExecStart, where systemd expands variables, and keeps it literal in Environment, where it does not", async () => {
    const { home, stubs, log } = await installerFixture();
    const nodeDirectory = join(dirname(stubs), "node$HOME");
    await mkdir(nodeDirectory);
    await symlink(process.execPath, join(nodeDirectory, "node"));
    const installPath = `${nodeDirectory}:${stubs}:/usr/bin:/bin`;

    const result = await install({ home, stubs, log, PATH: installPath });

    expect(result.code).toBe(0);
    const service = await readFile(join(home, ".config", "systemd", "user", "aidd-autopilot-watcher.service"), "utf8");
    expect(service).toContain(`ExecStart="${nodeDirectory.replaceAll("$", "$$$$")}/node" `);
    expect(service).toContain(`Environment="PATH=${installPath}"`);
  });
});

async function installerFixture(): Promise<{ home: string; stubs: string; log: string }> {
  const root = await mkdtemp(join(tmpdir(), "aidd-systemd-install-"));
  temporaryDirectories.push(root);
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  await mkdir(home, { recursive: true });
  await mkdir(stubs, { recursive: true });
  const log = join(root, "systemctl.log");
  const systemctl = join(stubs, "systemctl");
  await writeFile(systemctl, `#!/bin/sh\necho "$@" >> "${log}"\n`);
  await chmod(systemctl, 0o755);
  return { home, stubs, log };
}

function install(options: { home: string; stubs: string; log: string; PATH: string }): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile("bash", [resolve("scripts/install-systemd.sh")], {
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
