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

export interface OctokitGitHubTransportOptions {
  token: string;
  fetch?: typeof globalThis.fetch;
}

/** Production HTTP boundary. Tests inject GitHubTransport instead. */
export class OctokitGitHubTransport implements GitHubTransport {
  private readonly octokit: Octokit;

  constructor(options: OctokitGitHubTransportOptions) {
    if (options.token.length === 0) throw new Error("GitHub token is required");
    this.octokit = new Octokit({
      auth: options.token,
      ...(options.fetch === undefined ? {} : { request: { fetch: options.fetch } }),
    });
  }

  async request<T>(request: GitHubRequest): Promise<T> {
    const response = await this.octokit.request(
      `${request.method} ${request.path}`,
      request.parameters,
    );
    return response.data as T;
  }
}
