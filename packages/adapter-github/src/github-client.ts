import { Octokit } from "@octokit/core";

export type GitHubMethod = "GET" | "POST" | "PATCH";

export interface GitHubRequest {
  method: GitHubMethod;
  path: string;
  parameters: Record<string, unknown>;
}

export interface GitHubTransport {
  request<T>(request: GitHubRequest): Promise<T>;
}

/** Returns a token for the installation that owns `owner`'s repositories. */
export type GitHubTokenProvider = (owner: string) => Promise<string>;

export interface OctokitGitHubTransportOptions {
  token: GitHubTokenProvider;
  fetch?: typeof globalThis.fetch;
}

/**
 * Production HTTP boundary. Tests inject GitHubTransport instead. Every request names its owner, and
 * the token is asked for per request, so an expired installation token is replaced without a restart.
 */
export class OctokitGitHubTransport implements GitHubTransport {
  private readonly octokit: Octokit;

  constructor(private readonly options: OctokitGitHubTransportOptions) {
    this.octokit = new Octokit(options.fetch === undefined ? {} : { request: { fetch: options.fetch } });
  }

  async request<T>(request: GitHubRequest): Promise<T> {
    const owner = request.parameters.owner;
    if (typeof owner !== "string" || owner.length === 0) throw new Error(`GitHub request ${request.path} names no owner`);
    const token = await this.options.token(owner);
    const response = await this.octokit.request(
      `${request.method} ${request.path}`,
      { ...request.parameters, headers: { authorization: `token ${token}` } },
    );
    return response.data as T;
  }
}
