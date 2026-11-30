import type { Readable } from "node:stream";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { EnvelopeError, readStdinEnvelope } from "./stdin-envelope.js";
import { PublishError, publishBranch, type PublishOptions } from "./publish.js";

/**
 * Exit codes: 0 published, 1 refused or push failed, 2 usage or credential input error, 3 internal error.
 * stdout is one JSON line. The credential is read only from stdin and never printed.
 */
export const PUBLISH_EXIT = { published: 0, refused: 1, usage: 2, internal: 3 } as const;

const USAGE = "Usage: aidd-publish --bundle <file> --branch <aidd/...> --expected-tip <sha> "
  + "--remote <https://github.com/owner/repo.git> [--expected-remote-tip <sha>]\n"
  + "  stdin: one JSON line {\"schema\":\"aidd-runner-secrets/v1\",\"token\":...,\"expires_at\":...}\n";

type PublishFlag = "bundle" | "branch" | "expectedTip" | "expectedRemoteTip" | "remote" | "testingLocalRemote" | "testingRemote";

/**
 * `--testing-local-remote` and `--testing-remote` are only ever passed by the orchestrator's test
 * options. Production configuration cannot set them. A local remote must still be an absolute path,
 * and a testing remote must still be the exact URL the test names.
 */
const FLAGS: Record<string, PublishFlag> = {
  "--bundle": "bundle",
  "--branch": "branch",
  "--expected-tip": "expectedTip",
  // A follow-up's push onto an existing branch: the remote branch must still be at this commit.
  "--expected-remote-tip": "expectedRemoteTip",
  "--remote": "remote",
  "--testing-local-remote": "testingLocalRemote",
  "--testing-remote": "testingRemote",
};
const OPTIONAL_FLAGS: ReadonlySet<PublishFlag> = new Set(["expectedRemoteTip", "testingLocalRemote", "testingRemote"]);

/** Credential input limits. The line carries one short token and one timestamp. */
const ENVELOPE_MAX_BYTES = 8 * 1024;
const ENVELOPE_TIMEOUT_MS = 30_000;

export async function runPublishCli(argv: readonly string[], stdin: Readable): Promise<number> {
  let flags: Partial<Record<PublishFlag, string>> & Record<"bundle" | "branch" | "expectedTip" | "remote", string>;
  try {
    flags = parseFlags(argv);
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : "Invalid arguments"}\n${USAGE}`);
    return PUBLISH_EXIT.usage;
  }

  let credential: { token: string; expiresAt: string };
  try {
    const values = await readStdinEnvelope(stdin, ["token", "expires_at"], {
      maxBytes: ENVELOPE_MAX_BYTES,
      timeoutMs: ENVELOPE_TIMEOUT_MS,
    });
    credential = { token: values.token ?? "", expiresAt: values.expires_at ?? "" };
  } catch (error: unknown) {
    if (error instanceof EnvelopeError) {
      process.stdout.write(`${JSON.stringify({ status: "input-error" })}\n`);
      process.stderr.write(`${error.message}\n`);
      return PUBLISH_EXIT.usage;
    }
    return internalError();
  }

  const testing = testingOptions(flags);
  try {
    const published = await publishBranch({
      bundlePath: flags.bundle,
      branch: flags.branch,
      expectedTip: flags.expectedTip,
      ...(flags.expectedRemoteTip === undefined ? {} : { expectedRemoteTip: flags.expectedRemoteTip }),
      remote: flags.remote,
      credential,
      ...(testing === undefined ? {} : { testing }),
    });
    process.stdout.write(`${JSON.stringify({ status: "published", branch: published.branch, tip: published.tip })}\n`);
    return PUBLISH_EXIT.published;
  } catch (error: unknown) {
    if (error instanceof PublishError) {
      // The HTTP status is the only remote detail printed: no response body, no git message.
      const httpStatus = error.httpStatus === undefined ? {} : { http_status: error.httpStatus };
      process.stdout.write(`${JSON.stringify({ status: "refused", code: error.code, ...httpStatus })}\n`);
      process.stderr.write(`${error.message}\n`);
      return error.code === "invalid-input" ? PUBLISH_EXIT.usage : PUBLISH_EXIT.refused;
    }
    return internalError();
  }
}

function testingOptions(flags: Partial<Record<PublishFlag, string>>): PublishOptions["testing"] | undefined {
  if (flags.testingRemote !== undefined) return { allowRemote: flags.testingRemote };
  if (flags.testingLocalRemote !== undefined) return { allowLocalRemote: true as const };
  return undefined;
}

function internalError(): number {
  process.stdout.write(`${JSON.stringify({ status: "internal-error" })}\n`);
  process.stderr.write("publish failed with an internal error\n");
  return PUBLISH_EXIT.internal;
}

function parseFlags(argv: readonly string[]): Partial<Record<PublishFlag, string>> & Record<"bundle" | "branch" | "expectedTip" | "remote", string> {
  const values: Partial<Record<PublishFlag, string>> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? "";
    const value = argv[index + 1];
    const key = Object.hasOwn(FLAGS, flag) ? FLAGS[flag] : undefined;
    // Never echo an unknown argument: a credential pasted into argv must not reach stderr.
    if (key === undefined) throw new Error("Unknown argument");
    if (value === undefined || value.startsWith("--")) throw new Error(`Flag ${flag} requires a value`);
    values[key] = value;
  }
  for (const flag of Object.keys(FLAGS)) {
    const key = FLAGS[flag]!;
    if (!OPTIONAL_FLAGS.has(key) && values[key] === undefined) throw new Error(`${flag} is required`);
  }
  return values as Partial<Record<PublishFlag, string>> & Record<"bundle" | "branch" | "expectedTip" | "remote", string>;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) process.exitCode = await runPublishCli(process.argv.slice(2), process.stdin);
