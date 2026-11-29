import { sign, type KeyObject } from "node:crypto";
import { isRecord, parseRepository } from "./repository.js";

export type GitHubPermissionLevel = "read" | "write";
export type GitHubPermissions = Readonly<Record<string, GitHubPermissionLevel>>;

/**
 * The controller's own token: labels and comments (issues), pull requests, the default-branch config
 * file (contents read), ruleset bypass actors, which GitHub returns only to a caller with write access
 * to the ruleset (administration write), and CI results for follow-up runs (actions read).
 */
export const CONTROLLER_PERMISSIONS: GitHubPermissions = Object.freeze({
  issues: "write",
  pull_requests: "write",
  contents: "read",
  administration: "write",
  actions: "read",
});

/** The publish stage's token: push to the working branch of the one run repository. */
export const RUNNER_PERMISSIONS: GitHubPermissions = Object.freeze({ contents: "write" });

/** GitHub adds metadata read to every installation token. */
const IMPLICIT_PERMISSIONS: GitHubPermissions = Object.freeze({ metadata: "read" });

const API_BASE_URL = "https://api.github.com";
const JWT_BACKDATE_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 540;
/** A cached controller token is replaced once it has less than this left. */
const CONTROLLER_REFRESH_MARGIN_MS = 10 * 60 * 1000;
const TOKEN = /^[\x21-\x7e]{1,4096}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface InstallationCredential {
  token: string;
  expires_at: string;
}

export interface GitHubAppOptions {
  appId: number;
  privateKey: KeyObject;
  /** Installation id per repository owner (user or organization login). */
  installations: Readonly<Record<string, number>>;
  /** Every repository the controller serves. Tokens are scoped to these and no others. */
  repositories: readonly string[];
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}

/**
 * Mints installation access tokens from the App's private key. Controller tokens are cached in memory
 * per owner and never written anywhere. Runner credentials are minted fresh for each publish, scoped to
 * one repository with contents write, and never cached.
 */
export class GitHubApp {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => Date;
  private readonly controllerTokens = new Map<string, Promise<{ token: string; expiresAtMs: number }>>();

  constructor(private readonly options: GitHubAppOptions) {
    if (!Number.isInteger(options.appId) || options.appId < 1) throw new Error("GitHub App id must be a positive integer");
    if (options.privateKey.type !== "private") throw new Error("GitHub App key must be a private key");
    options.repositories.forEach(parseRepository);
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  /** RS256 JWT for the App itself. Backdated for clock drift and valid for under ten minutes, as GitHub requires. */
  appJwt(): string {
    const issuedAt = Math.floor(this.now().getTime() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({
      iss: String(this.options.appId),
      iat: issuedAt - JWT_BACKDATE_SECONDS,
      exp: issuedAt + JWT_LIFETIME_SECONDS,
    }));
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), this.options.privateKey).toString("base64url");
    return `${header}.${payload}.${signature}`;
  }

  /** The controller's token for `owner`'s installation, from the in-memory cache while it has time left. */
  async controllerToken(owner: string): Promise<string> {
    const cached = this.controllerTokens.get(owner);
    if (cached !== undefined) {
      const settled = await cached.catch(() => undefined);
      if (settled !== undefined && settled.expiresAtMs - this.now().getTime() > CONTROLLER_REFRESH_MARGIN_MS) return settled.token;
      if (this.controllerTokens.get(owner) !== cached) return this.controllerToken(owner);
    }
    const repositories = this.options.repositories
      .map(parseRepository)
      .filter((repository) => repository.owner === owner)
      .map((repository) => repository.repo);
    const pending = this.mint(owner, repositories, CONTROLLER_PERMISSIONS)
      .then((credential) => ({ token: credential.token, expiresAtMs: Date.parse(credential.expires_at) }));
    this.controllerTokens.set(owner, pending);
    try {
      return (await pending).token;
    } catch (error: unknown) {
      if (this.controllerTokens.get(owner) === pending) this.controllerTokens.delete(owner);
      throw error;
    }
  }

  /** A new token for one repository with contents write only. Each call mints; nothing is cached. */
  mintRunnerCredential(repository: string): Promise<InstallationCredential> {
    if (!this.options.repositories.includes(repository)) {
      return Promise.reject(new Error(`GitHub App credential refused: ${repository} is not configured`));
    }
    const { owner, repo } = parseRepository(repository);
    return this.mint(owner, [repo], RUNNER_PERMISSIONS);
  }

  private async mint(owner: string, repositories: readonly string[], permissions: GitHubPermissions): Promise<InstallationCredential> {
    const installation = this.options.installations[owner];
    if (installation === undefined) throw new Error(`GitHub App has no installation configured for ${owner}`);
    if (repositories.length === 0) throw new Error(`GitHub App credential refused: no configured repository for ${owner}`);
    const response = await this.fetch(`${API_BASE_URL}/app/installations/${installation}/access_tokens`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.appJwt()}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ repositories, permissions }),
    });
    // The body of a refusal is never reported: only the status leaves this function.
    if (response.status !== 201) throw new Error(`GitHub App installation token request for ${owner} failed with HTTP ${response.status}`);
    const value = await response.json() as unknown;
    return this.validate(value, owner, repositories, permissions);
  }

  private validate(value: unknown, owner: string, repositories: readonly string[], permissions: GitHubPermissions): InstallationCredential {
    if (!isRecord(value) || typeof value.token !== "string" || !TOKEN.test(value.token)) {
      throw new Error("GitHub App returned a malformed installation token");
    }
    if (typeof value.expires_at !== "string" || !RFC3339.test(value.expires_at) || Number.isNaN(Date.parse(value.expires_at))) {
      throw new Error("GitHub App returned an installation token without a valid expiry");
    }
    if (Date.parse(value.expires_at) <= this.now().getTime()) throw new Error("GitHub App returned an installation token that has already expired");
    const expected = { ...permissions, ...IMPLICIT_PERMISSIONS };
    const granted = isRecord(value.permissions) ? value.permissions : {};
    const grantedKeys = Object.keys(granted).sort();
    if (grantedKeys.join() !== Object.keys(expected).sort().join() || grantedKeys.some((key) => granted[key] !== expected[key])) {
      throw new Error("GitHub App installation token does not carry exactly the requested permissions");
    }
    const scoped = Array.isArray(value.repositories) ? value.repositories : undefined;
    const scopedNames = scoped?.map((repository) => isRecord(repository) ? repository.full_name : undefined);
    const expectedNames = repositories.map((repo) => `${owner}/${repo}`);
    if (scopedNames === undefined
      || scopedNames.length !== expectedNames.length
      || !scopedNames.every((name) => typeof name === "string" && expectedNames.some((expectedName) => expectedName.toLowerCase() === name.toLowerCase()))) {
      throw new Error("GitHub App installation token is not scoped to exactly the requested repositories");
    }
    return { token: value.token, expires_at: value.expires_at };
  }
}

function base64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}
