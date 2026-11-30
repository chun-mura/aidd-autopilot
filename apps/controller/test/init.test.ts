import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { testGitHubAppKeyPath } from "../../../fixtures/github-app.js";
import { loadConfig } from "../src/config.js";
import type { InitPrompt } from "../src/init.js";
import { runCli } from "../src/main.js";

const temporaryDirectories: string[] = [];
const MODEL_TOKEN = "sk-ant-oat01-init-test-token-value";
const RUNNER_IMAGE = `sha256:${"a".repeat(64)}`;
const PROXY_IMAGE = `sha256:${"b".repeat(64)}`;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-init-")));
  temporaryDirectories.push(path);
  return path;
}

function flags(root: string, extra: string[] = []): string[] {
  return [
    "--repository", `owner/repo=${join(root, "clone")}`,
    "--app-id", "123",
    "--private-key-path", testGitHubAppKeyPath(),
    "--installation", "owner=456",
    "--classification", "internal",
    "--approved-by", "policy-owner",
    "--approved-on", "2026-11-30",
    "--container-runtime", process.execPath,
    ...extra,
  ];
}

async function init(arguments_: string[], options: { stdin?: string; prompt?: InitPrompt; tty?: boolean; configPath: string }) {
  const stdout = captureStream();
  const stderr = captureStream();
  const stdin = Object.assign(Readable.from(options.stdin === undefined ? [] : [options.stdin]), { isTTY: options.tty === true });
  const exitCode = await runCli(["init", ...arguments_], {
    configPath: options.configPath,
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    findExecutable: async () => undefined,
    now: () => new Date("2026-11-30T01:02:03.004Z"),
    ...(options.prompt === undefined ? {} : { initPrompt: options.prompt }),
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

describe("init", () => {
  it("writes an owner-only config in a new 0700 directory that the controller loads, with the token from stdin", async () => {
    const root = await directory();
    const configPath = join(root, "home", "config.json");

    const result = await init(flags(root, ["--runner-image", RUNNER_IMAGE, "--proxy-image", PROXY_IMAGE]), { stdin: `${MODEL_TOKEN}\n`, configPath });

    expect(result.exitCode).toBe(0);
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, "home"))).mode & 0o777).toBe(0o700);
    const config = await loadConfig(configPath);
    expect(config.runnerModelToken).toBe(MODEL_TOKEN);
    expect(config.githubApp).toEqual({ appId: 123, privateKeyPath: testGitHubAppKeyPath(), installations: { owner: 456 } });
    expect(config.repositoryWorkspaces).toEqual({ "owner/repo": join(root, "clone") });
    expect(config.egress).toBe("allowlist");
    expect(config.dataDirectory).toBe(join(root, "home"));
    // The key is referenced by path, never copied into the config.
    expect(await readFile(configPath, "utf8")).not.toContain("PRIVATE KEY");
    expect(result.stdout + result.stderr).not.toContain(MODEL_TOKEN);
    expect(result.stdout).toContain("bin/aidd-autopilot doctor");
    expect(result.stdout).not.toContain("build-image");
    expect(await readdir(join(root, "home"))).toEqual(["config.json"]);
  });

  it("leaves the images out and points to build-image.sh when they are not given", async () => {
    const root = await directory();
    const configPath = join(root, "config.json");
    await chmod(root, 0o700);

    const result = await init(flags(root), { stdin: MODEL_TOKEN, configPath });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`AP_CONTROLLER_CONFIG=${configPath} scripts/build-image.sh`);
    await expect(loadConfig(configPath)).rejects.toThrow("runner_image");
  });

  it.each(["--model-token", "--runner-model-token", "--api-key", "--token"])("refuses a secret passed as %s, before writing anything", async (flag) => {
    const root = await directory();
    const configPath = join(root, "home", "config.json");

    const result = await init([...flags(root), flag, MODEL_TOKEN], { stdin: MODEL_TOKEN, configPath });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("secrets are not accepted as arguments");
    expect(result.stderr).not.toContain(MODEL_TOKEN);
    await expect(stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lists every missing value when stdin is not a terminal, and writes nothing", async () => {
    const root = await directory();
    const configPath = join(root, "home", "config.json");

    const result = await init(["--repository", `owner/repo=${join(root, "clone")}`], { stdin: MODEL_TOKEN, configPath });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("missing values: --app-id, --private-key-path, --installation owner=<id>, --classification, --approved-by, --approved-on, --container-runtime");
    await expect(stat(join(root, "home"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses an empty stdin token", async () => {
    const root = await directory();
    const result = await init(flags(root), { stdin: "\n", configPath: join(root, "home", "config.json") });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("no model token");
  });

  it("refuses to replace an existing config without --force and leaves it unchanged", async () => {
    const root = await directory();
    await chmod(root, 0o700);
    const configPath = join(root, "config.json");
    await writeFile(configPath, "{\"old\":true}\n", { mode: 0o600 });

    const result = await init(flags(root), { stdin: MODEL_TOKEN, configPath });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("already exists. Pass --force");
    expect(await readFile(configPath, "utf8")).toBe("{\"old\":true}\n");
  });

  it("with --force keeps the previous config as an owner-only backup", async () => {
    const root = await directory();
    await chmod(root, 0o700);
    const configPath = join(root, "config.json");
    await writeFile(configPath, "{\"old\":true}\n", { mode: 0o644 });
    await chmod(configPath, 0o644);

    const result = await init(flags(root, ["--force"]), { stdin: MODEL_TOKEN, configPath });

    const backup = `${configPath}.backup-2026-11-30T01-02-03-004Z`;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(backup);
    expect(await readFile(backup, "utf8")).toBe("{\"old\":true}\n");
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({ runner_model_token: MODEL_TOKEN });
  });

  it("refuses a config directory that group or others can open", async () => {
    const root = await directory();
    const parent = join(root, "shared");
    await mkdir(parent);
    await chmod(parent, 0o755);

    const result = await init(flags(root), { stdin: MODEL_TOKEN, configPath: join(parent, "config.json") });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`chmod 700 ${parent}`);
    expect(await readdir(parent)).toEqual([]);
  });

  it.each([
    ["is open to group or others", async (parent: string) => { await mkdir(parent); await chmod(parent, 0o755); }, "chmod 700"],
    ["is a file", async (parent: string) => { await writeFile(parent, ""); }, "not a directory"],
  ])("refuses a config directory that %s before asking for anything on a terminal", async (_case, prepare, message) => {
    const root = await directory();
    const parent = join(root, "parent");
    await prepare(parent);
    const asked: string[] = [];
    const prompt: InitPrompt = {
      ask: async (question) => { asked.push(question); return ""; },
      askSecret: async (question) => { asked.push(question); return MODEL_TOKEN; },
    };

    const result = await init([], { tty: true, prompt, configPath: join(parent, "config.json") });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(asked).toEqual([]);
  });

  it("asks for missing values on a terminal and reads the token with the hidden prompt", async () => {
    const root = await directory();
    const configPath = join(root, "home", "config.json");
    const answers: Record<string, string> = {
      "Repository (owner/repo)": "owner/repo",
      [`Local clone of owner/repo (absolute path)`]: join(root, "clone"),
      "Another repository (owner/repo, blank to finish)": "",
      "GitHub App ID": "123",
      "GitHub App private key file (path; the key is not copied)": testGitHubAppKeyPath(),
      "GitHub App installation ID for owner": "456",
      "Model auth mode (oauth or api_key)": "api_key",
      "Data classification approved for sending to the model API": "internal",
      "Who approved it": "policy-owner",
      "Approval date (YYYY-MM-DD)": "2026-11-30",
      "Container runtime (absolute path of docker)": process.execPath,
    };
    const asked: string[] = [];
    const secrets: string[] = [];
    const prompt: InitPrompt = {
      ask: async (question, fallback) => {
        asked.push(question);
        return answers[question] ?? fallback ?? "";
      },
      askSecret: async (question) => {
        secrets.push(question);
        return MODEL_TOKEN;
      },
    };

    const result = await init([], { tty: true, prompt, configPath });

    expect(result.exitCode).toBe(0);
    expect(asked).toEqual([...Object.keys(answers).slice(0, 10), "Controller data directory", "Container runtime (absolute path of docker)"]);
    expect(secrets).toEqual(["Model API key (input hidden)"]);
    expect(result.stdout + result.stderr).not.toContain(MODEL_TOKEN);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
      runner_model_token: MODEL_TOKEN,
      runner_model_auth_mode: "api_key",
      data_directory: join(root, "home"),
    });
  });
});

function captureStream(): { stream: Writable; text: () => string } {
  let contents = "";
  return {
    stream: new Writable({ write(chunk, _encoding, done) { contents += String(chunk); done(); } }),
    text: () => contents,
  };
}
