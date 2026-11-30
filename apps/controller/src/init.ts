import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

/** Asks the operator for values. Prompts go to stderr, so stdout carries only the result. */
export interface InitPrompt {
  ask: (question: string, fallback?: string) => Promise<string>;
  /** Reads a secret without echoing it. */
  askSecret: (question: string) => Promise<string>;
}

export interface InitDependencies {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  /** Default config path: AIDD_AUTOPILOT_CONFIG or ~/.aidd-autopilot/config.json. */
  defaultConfigPath: string;
  /** Resolves a command on PATH to its absolute path, or undefined. */
  findExecutable: (command: string) => Promise<string | undefined>;
  now: () => Date;
  /** Interactive prompts. Defaults to the terminal; used only when stdin is a TTY. */
  prompt?: InitPrompt;
}

interface InitOptions {
  configPath?: string;
  repositories: Array<{ repository: string; workspace: string }>;
  appId?: string;
  privateKeyPath?: string;
  installations: Record<string, string>;
  modelAuthMode?: string;
  classification?: string;
  approvedBy?: string;
  approvedOn?: string;
  dataDirectory?: string;
  containerRuntime?: string;
  runnerImage?: string;
  proxyImage?: string;
  force: boolean;
}

const VALUE_FLAGS: Readonly<Record<string, keyof InitOptions>> = {
  "--config": "configPath",
  "--app-id": "appId",
  "--private-key-path": "privateKeyPath",
  "--model-auth-mode": "modelAuthMode",
  "--classification": "classification",
  "--approved-by": "approvedBy",
  "--approved-on": "approvedOn",
  "--data-directory": "dataDirectory",
  "--container-runtime": "containerRuntime",
  "--runner-image": "runnerImage",
  "--proxy-image": "proxyImage",
};

export const INIT_USAGE = "Usage: aidd-autopilot init [--config <path>] [--repository <owner/repo>=<local clone>]... [--app-id <id>] "
  + "[--private-key-path <path>] [--installation <owner>=<id>]... [--model-auth-mode oauth|api_key] [--classification <text>] "
  + "[--approved-by <name>] [--approved-on <YYYY-MM-DD>] [--data-directory <path>] [--container-runtime <path>] "
  + "[--runner-image <ref>] [--proxy-image <ref>] [--force]  (the model token is read from stdin, never from an argument)\n";

class InitError extends Error {}

/**
 * Writes a controller config skeleton, owner-only. Values come from flags and, when stdin is a terminal,
 * from prompts. The model token is read from stdin (a hidden prompt on a terminal) and never accepted as an
 * argument. The App private key is referenced by path; its contents are not read or copied. Validation is
 * left to `doctor`, which loads the file with the controller's own loader.
 */
export async function runInit(arguments_: string[], dependencies: InitDependencies): Promise<number> {
  try {
    const options = parseInitArguments(arguments_);
    const interactive = dependencies.stdin.isTTY === true;
    const prompt = interactive ? dependencies.prompt ?? terminalPrompt(dependencies.stdin, dependencies.stderr) : undefined;
    const configPath = resolve(options.configPath ?? dependencies.defaultConfigPath);
    // Refuse before asking for anything, so an operator does not type a token for nothing.
    const existing = await existingFile(configPath);
    if (existing && !options.force) throw new InitError(`${configPath} already exists. Pass --force to replace it; the current file is kept as an owner-only backup.`);
    const parentExists = await assertOwnerOnlyParent(dirname(configPath));

    const config = await collectConfig(options, configPath, dependencies, prompt);
    if (!parentExists) await createOwnerOnlyParent(dirname(configPath));
    const backup = existing ? await backupConfig(configPath, dependencies.now()) : undefined;
    await writeOwnerOnly(configPath, `${JSON.stringify(config, null, 2)}\n`);

    const lines = [`wrote ${configPath} (mode 0600)`];
    if (backup !== undefined) lines.push(`kept the previous config as ${backup} (mode 0600)`);
    lines.push("next:");
    if (config.runner_image === undefined || config.proxy_image === undefined) {
      lines.push(`  AP_CONTROLLER_CONFIG=${configPath} scripts/build-image.sh   # writes runner_image and proxy_image`);
    }
    lines.push("  bin/aidd-autopilot doctor");
    dependencies.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  } catch (error: unknown) {
    if (error instanceof InitUsageError) {
      dependencies.stderr.write(`${error.message}\n${INIT_USAGE}`);
      return 2;
    }
    dependencies.stderr.write(`init: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

class InitUsageError extends Error {}

function parseInitArguments(arguments_: string[]): InitOptions {
  const options: InitOptions = { repositories: [], installations: {}, force: false };
  for (let index = 0; index < arguments_.length; index += 1) {
    const flag = arguments_[index]!;
    if (flag === "--force") {
      options.force = true;
      continue;
    }
    const known = flag in VALUE_FLAGS || flag === "--repository" || flag === "--installation";
    if (!known) {
      // A secret on the command line ends up in shell history and in the process list.
      if (/token|secret|password|api[-_]?key/i.test(flag)) {
        throw new InitUsageError(`${flag}: secrets are not accepted as arguments. The model token is read from stdin.`);
      }
      throw new InitUsageError(`unknown argument: ${flag}`);
    }
    const value = arguments_[index + 1];
    if (value === undefined || value.startsWith("--")) throw new InitUsageError(`${flag} needs a value`);
    index += 1;
    if (flag === "--repository") {
      const [repository, workspace] = splitPair(value, flag);
      options.repositories.push({ repository, workspace });
    } else if (flag === "--installation") {
      const [owner, id] = splitPair(value, flag);
      options.installations[owner] = id;
    } else {
      (options as unknown as Record<string, string>)[VALUE_FLAGS[flag]!] = value;
    }
  }
  return options;
}

function splitPair(value: string, flag: string): [string, string] {
  const separator = value.indexOf("=");
  if (separator <= 0 || separator === value.length - 1) throw new InitUsageError(`${flag} takes <name>=<value>`);
  return [value.slice(0, separator), value.slice(separator + 1)];
}

interface ConfigSkeleton {
  repositories: string[];
  repository_workspaces: Record<string, string>;
  repository_model_data_policies: Record<string, { classification: string; approved_by: string; approved_on: string }>;
  github_app: { app_id: number; private_key_path: string; installations: Record<string, number> };
  runner_model_token: string;
  runner_model_auth_mode: string;
  runner_image?: string;
  proxy_image?: string;
  container_runtime: string;
  data_directory: string;
  egress: "allowlist";
  egress_allowlist: { deps: string[]; agent: string[]; publish: string[] };
}

async function collectConfig(options: InitOptions, configPath: string, dependencies: InitDependencies, prompt: InitPrompt | undefined): Promise<ConfigSkeleton> {
  const missing: string[] = [];
  const value = async (current: string | undefined, flag: string, question: string, fallback?: string): Promise<string | undefined> => {
    if (current !== undefined && current.length > 0) return current;
    if (prompt !== undefined) {
      const answer = (await prompt.ask(question, fallback)).trim();
      if (answer.length > 0) return answer;
    } else if (fallback !== undefined) return fallback;
    missing.push(flag);
    return undefined;
  };

  const repositories = [...options.repositories];
  if (repositories.length === 0 && prompt !== undefined) {
    for (;;) {
      const repository = (await prompt.ask(repositories.length === 0 ? "Repository (owner/repo)" : "Another repository (owner/repo, blank to finish)")).trim();
      if (repository.length === 0) break;
      const workspace = (await prompt.ask(`Local clone of ${repository} (absolute path)`)).trim();
      repositories.push({ repository, workspace });
    }
  }
  if (repositories.length === 0) missing.push("--repository");
  for (const { repository } of repositories) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) throw new InitError(`repository must be owner/repo: ${repository}`);
  }

  const appId = await value(options.appId, "--app-id", "GitHub App ID");
  const privateKeyPath = await value(options.privateKeyPath, "--private-key-path", "GitHub App private key file (path; the key is not copied)");
  const installations: Record<string, number> = {};
  for (const owner of [...new Set(repositories.map(({ repository }) => repository.split("/")[0]!))]) {
    const id = await value(options.installations[owner], `--installation ${owner}=<id>`, `GitHub App installation ID for ${owner}`);
    if (id !== undefined) installations[owner] = positiveInteger(id, `installation id for ${owner}`);
  }
  const modelAuthMode = await value(options.modelAuthMode, "--model-auth-mode", "Model auth mode (oauth or api_key)", "oauth");
  if (modelAuthMode !== undefined && modelAuthMode !== "oauth" && modelAuthMode !== "api_key") throw new InitError("--model-auth-mode must be oauth or api_key");
  const classification = await value(options.classification, "--classification", "Data classification approved for sending to the model API");
  const approvedBy = await value(options.approvedBy, "--approved-by", "Who approved it");
  const approvedOn = await value(options.approvedOn, "--approved-on", "Approval date (YYYY-MM-DD)");
  const dataDirectory = await value(options.dataDirectory, "--data-directory", "Controller data directory", dirname(configPath));
  const containerRuntime = await value(options.containerRuntime, "--container-runtime", "Container runtime (absolute path of docker)", await dependencies.findExecutable("docker"));
  if (missing.length > 0) throw new InitError(`missing values: ${missing.join(", ")}. Pass them as flags, or run init in a terminal to be asked.`);

  const token = prompt !== undefined
    ? (await prompt.askSecret(`Model ${modelAuthMode === "api_key" ? "API key" : "OAuth token"} (input hidden)`)).trim()
    : (await readAll(dependencies.stdin)).trim();
  if (token.length === 0) throw new InitError("no model token: pipe it on stdin (for example from a file or the clipboard), or run init in a terminal to be asked");
  if (/\s/.test(token)) throw new InitError("the model token must be a single line without spaces");

  const workspaces = Object.fromEntries(repositories.map(({ repository, workspace }) => [repository, resolve(workspace)]));
  const policy = { classification: classification!, approved_by: approvedBy!, approved_on: approvedOn! };
  return {
    repositories: repositories.map(({ repository }) => repository),
    repository_workspaces: workspaces,
    repository_model_data_policies: Object.fromEntries(repositories.map(({ repository }) => [repository, { ...policy }])),
    github_app: { app_id: positiveInteger(appId!, "--app-id"), private_key_path: resolve(privateKeyPath!), installations },
    runner_model_token: token,
    runner_model_auth_mode: modelAuthMode!,
    ...(options.runnerImage === undefined ? {} : { runner_image: options.runnerImage }),
    ...(options.proxyImage === undefined ? {} : { proxy_image: options.proxyImage }),
    container_runtime: resolve(containerRuntime!),
    data_directory: resolve(dataDirectory!),
    egress: "allowlist",
    egress_allowlist: { deps: [], agent: [], publish: [] },
  };
}

function positiveInteger(value: string, name: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new InitError(`${name} must be a positive integer`);
  return Number(value);
}

async function existingFile(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile()) throw new InitError(`${path} exists and is not a regular file`);
    return true;
  } catch (error: unknown) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * An existing config directory must already be closed to group and others. Returns false when it is missing.
 * Checked before any prompt, so an operator does not type a token into a run that cannot write it.
 */
async function assertOwnerOnlyParent(directory: string): Promise<boolean> {
  try {
    const metadata = await lstat(directory);
    if (!metadata.isDirectory()) throw new InitError(`${directory} is not a directory`);
    if ((metadata.mode & 0o077) !== 0) throw new InitError(`${directory} must be owner-only: chmod 700 ${directory}`);
    return true;
  } catch (error: unknown) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Created only after every value is collected, so a refused or aborted init leaves no directory behind. */
async function createOwnerOnlyParent(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function backupConfig(path: string, now: Date): Promise<string> {
  const backup = `${path}.backup-${now.toISOString().replace(/[:.]/g, "-")}`;
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let contents: Buffer;
  try {
    contents = await source.readFile();
  } finally {
    await source.close();
  }
  const target = await open(backup, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await target.chmod(0o600);
    await target.writeFile(contents);
    await target.sync();
  } finally {
    await target.close();
  }
  return backup;
}

/** Writes a sibling temporary file 0600 and renames it into place, so no reader sees a partial or open-mode file. */
async function writeOwnerOnly(path: string, contents: string): Promise<void> {
  const temporary = `${path}.tmp-${randomUUID()}`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(contents);
    await file.sync();
  } catch (error: unknown) {
    await file.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await file.close();
  await rename(temporary, path);
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function terminalPrompt(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): InitPrompt {
  return {
    ask: async (question, fallback) => {
      const reader = createInterface({ input, output, terminal: true });
      try {
        const answer = await new Promise<string>((done) => reader.question(`${question}${fallback === undefined ? "" : ` [${fallback}]`}: `, done));
        return answer.trim().length === 0 && fallback !== undefined ? fallback : answer;
      } finally {
        reader.close();
      }
    },
    askSecret: (question) => readHidden(input as NodeJS.ReadStream, output, `${question}: `),
  };
}

/** Reads one line in raw mode without echoing it. Ctrl-C aborts. */
function readHidden(input: NodeJS.ReadStream, output: NodeJS.WritableStream, question: string): Promise<string> {
  output.write(question);
  input.setRawMode(true);
  input.setEncoding("utf8");
  input.resume();
  return new Promise((done, fail) => {
    let value = "";
    const finish = (): void => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
      output.write("\n");
    };
    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === "\r" || character === "\n") {
          finish();
          done(value);
          return;
        }
        if (character === "\u0003") {
          finish();
          fail(new InitError("aborted"));
          return;
        }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else value += character;
      }
    };
    input.on("data", onData);
  });
}
