import {
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfigFile,
  type RepositoryConfigSnapshot,
  type RepositoryConfigSource,
} from "@aidd-autopilot/core";
import { OctokitGitHubTransport, type GitHubTokenProvider, type GitHubTransport } from "./github-client.js";
import { isRecord, parseRepository } from "./repository.js";

export const REPOSITORY_CONFIG_MAX_BYTES = 64 * 1024;

export interface GitHubRepositoryConfigSourceOptions {
  transport?: GitHubTransport;
  token?: GitHubTokenProvider;
}

/** Reads `.aidd/autopilot.json` from the default branch. Never passes a ref, so a pull request cannot supply its own settings. */
export class GitHubRepositoryConfigSource implements RepositoryConfigSource {
  private readonly transport: GitHubTransport;

  constructor(options: GitHubRepositoryConfigSourceOptions) {
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  async read(repository: string): Promise<RepositoryConfigSnapshot> {
    const { owner, repo } = parseRepository(repository);
    const info = await this.transport.request<unknown>({ method: "GET", path: "/repos/{owner}/{repo}", parameters: { owner, repo } });
    if (!isRecord(info) || typeof info.default_branch !== "string" || info.default_branch.length === 0) {
      throw new Error(`GitHub returned no default branch for ${repository}`);
    }
    let contents: unknown;
    try {
      contents = await this.transport.request<unknown>({
        method: "GET",
        // The path is literal so its slashes are never URL-encoded as a template parameter.
        path: `/repos/{owner}/{repo}/contents/${REPOSITORY_CONFIG_PATH}`,
        parameters: { owner, repo },
      });
    } catch (error: unknown) {
      if (isRecord(error) && error.status === 404) return { default_branch: info.default_branch, file: { kind: "absent" } };
      // The default media type answers a file over 1 MB with 403 too_large; that is an oversized config, not an outage.
      if (isTooLarge(error)) return { default_branch: info.default_branch, file: { kind: "invalid", blob_sha: null, reason: tooLargeReason() } };
      throw new Error(`Cannot read ${REPOSITORY_CONFIG_PATH} from ${repository}`, { cause: error });
    }
    const file = decodeContents(contents);
    if (file.kind !== "present") return { default_branch: info.default_branch, file };
    return { default_branch: info.default_branch, file: await this.requireRegularFile(owner, repo, file) };
  }

  /**
   * The contents endpoint follows a symlink and reports its target as a file, so only the parent directory
   * listing shows what the entry itself is. A symlinked config could be retargeted by an agent change.
   */
  private async requireRegularFile(owner: string, repo: string, file: RepositoryConfigFile): Promise<RepositoryConfigFile> {
    const listing = await this.transport.request<unknown>({
      method: "GET",
      path: `/repos/{owner}/{repo}/contents/${REPOSITORY_CONFIG_DIRECTORY}`,
      parameters: { owner, repo },
    });
    const entry = Array.isArray(listing)
      ? listing.find((candidate) => isRecord(candidate) && candidate.name === REPOSITORY_CONFIG_NAME)
      : undefined;
    if (!isRecord(entry) || typeof entry.type !== "string") {
      throw new Error(`GitHub returned a directory listing without ${REPOSITORY_CONFIG_PATH}`);
    }
    if (entry.type === "file") return file;
    return {
      kind: "invalid",
      blob_sha: typeof entry.sha === "string" ? entry.sha : null,
      reason: notRegularFileReason(entry.type),
    };
  }
}

const REPOSITORY_CONFIG_DIRECTORY = ".aidd";
const REPOSITORY_CONFIG_NAME = "autopilot.json";

function notRegularFileReason(type: string): string {
  return `${REPOSITORY_CONFIG_PATH} is a ${type}, not a regular file`;
}

function tooLargeReason(): string {
  return `${REPOSITORY_CONFIG_PATH} is larger than ${REPOSITORY_CONFIG_MAX_BYTES} bytes`;
}

function isTooLarge(error: unknown): boolean {
  if (!isRecord(error) || error.status !== 403 || !isRecord(error.response) || !isRecord(error.response.data)) return false;
  const errors = error.response.data.errors;
  return Array.isArray(errors) && errors.some((entry) => isRecord(entry) && entry.code === "too_large");
}

function decodeContents(contents: unknown): RepositoryConfigFile {
  if (Array.isArray(contents)) {
    return { kind: "invalid", blob_sha: null, reason: `${REPOSITORY_CONFIG_PATH} is a directory, not a file` };
  }
  if (!isRecord(contents) || typeof contents.sha !== "string" || typeof contents.size !== "number") {
    throw new Error(`GitHub returned an invalid contents response for ${REPOSITORY_CONFIG_PATH}`);
  }
  const blobSha = contents.sha;
  if (contents.type !== "file") {
    return { kind: "invalid", blob_sha: blobSha, reason: notRegularFileReason(String(contents.type)) };
  }
  // A symlink is answered with its target's content, so a different path means the entry is a link.
  if (typeof contents.path === "string" && contents.path !== REPOSITORY_CONFIG_PATH) {
    return { kind: "invalid", blob_sha: blobSha, reason: notRegularFileReason("symlink") };
  }
  const tooLarge: RepositoryConfigFile = {
    kind: "invalid", blob_sha: blobSha, reason: tooLargeReason(),
  };
  if (contents.size > REPOSITORY_CONFIG_MAX_BYTES) return tooLarge;
  if (contents.encoding !== "base64" || typeof contents.content !== "string") {
    throw new Error(`GitHub returned ${REPOSITORY_CONFIG_PATH} without base64 content`);
  }
  const bytes = Buffer.from(contents.content, "base64");
  if (bytes.length > REPOSITORY_CONFIG_MAX_BYTES) return tooLarge;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { kind: "invalid", blob_sha: blobSha, reason: `${REPOSITORY_CONFIG_PATH} starts with a byte order mark` };
  }
  try {
    return { kind: "present", blob_sha: blobSha, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { kind: "invalid", blob_sha: blobSha, reason: `${REPOSITORY_CONFIG_PATH} is not valid UTF-8` };
  }
}
