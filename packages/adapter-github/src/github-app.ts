import { sign, type KeyObject } from "node:crypto";
import { isRecord, parseRepository } from "./repository.js";

export type GitHubPermissionLevel = "read" | "write";
export type GitHubPermissions = Readonly<Record<string, GitHubPermissionLevel>>;

/**
 * The controller's own token: labels and comments (issues), pull requests, the default-branch config
 * file (contents read), ruleset bypass actors, which GitHub returns only to a caller with write
 * access to the ruleset (administration write), and completed GitHub Actions runs (actions read).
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

/** GitHub grants metadata read to every installation token; a response may or may not list it. */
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
  /**
   * Reads and validates the private key. Called on first use, not at construction, so commands that
   * never talk to GitHub (stop, status, resume, prune, container cleanup) keep working with a bad key file.
   * A successful read is kept; a failed one is tried again next time.
   */
  privateKey: () => Promise<KeyObject>;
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
  private key: Promise<KeyObject> | undefined;
  private bot: Promise<string> | undefined;

  constructor(private readonly options: GitHubAppOptions) {
    if (!Number.isInteger(options.appId) || options.appId < 1) throw new Error("GitHub App id must be a positive integer");
    options.repositories.forEach(parseRepository);
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  /** RS256 JWT for the App itself. Backdated for clock drift and valid for under ten minutes, as GitHub requires. */
  async appJwt(): Promise<string> {
    const privateKey = await this.privateKey();
    const issuedAt = Math.floor(this.now().getTime() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({
      iss: String(this.options.appId),
      iat: issuedAt - JWT_BACKDATE_SECONDS,
      exp: issuedAt + JWT_LIFETIME_SECONDS,
    }));
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
    return `${header}.${payload}.${signature}`;
  }

  /**
   * The login of the App's bot user (`<slug>[bot]`), which authors every Issue the controller opens. Read once
   * from GET /app with the App JWT and kept; a failed read is tried again next time.
   */
  botLogin(): Promise<string> {
    if (this.bot === undefined) {
      const loading = (async () => {
        const response = await this.fetch(`${API_BASE_URL}/app`, {
          headers: { accept: "application/vnd.github+json", authorization: `Bearer ${await this.appJwt()}`, "x-github-api-version": "2022-11-28" },
        });
        if (response.status !== 200) throw new Error(`GitHub App lookup failed with HTTP ${response.status}`);
        const value = await response.json() as unknown;
        if (!isRecord(value) || typeof value.slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(value.slug)) {
          throw new Error("GitHub App lookup returned no valid slug");
        }
        return `${value.slug}[bot]`;
      })();
      this.bot = loading;
      loading.catch(() => { if (this.bot === loading) this.bot = undefined; });
    }
    return this.bot;
  }

  /** Revokes an installation token with that token. A refusal is reported by HTTP status only. */
  async revokeInstallationToken(token: string): Promise<void> {
    const response = await this.fetch(`${API_BASE_URL}/installation/token`, {
      method: "DELETE",
      headers: { accept: "application/vnd.github+json", authorization: `token ${token}`, "x-github-api-version": "2022-11-28" },
    });
    if (response.status !== 204) throw new Error(`GitHub installation token revocation failed with HTTP ${response.status}`);
  }

  private privateKey(): Promise<KeyObject> {
    if (this.key === undefined) {
      const loading = this.options.privateKey().then((key) => {
        if (key.type !== "private") throw new Error("GitHub App key must be a private key");
        return key;
      });
      this.key = loading;
      loading.catch(() => { if (this.key === loading) this.key = undefined; });
    }
    return this.key;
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
        authorization: `Bearer ${await this.appJwt()}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ repositories, permissions }),
    });
    // The body of a refusal is never reported: only the status, and what was asked for, leave this function.
    if (response.status === 422) {
      throw new Error(`GitHub App installation token request for ${owner} failed with HTTP 422: the installation has not granted every requested permission (${describePermissions(permissions)}). `
        + "If the App gained a permission (Actions: Read for automations), approve the new permissions on the installation (GitHub → Settings → Applications → the App → Review request)");
    }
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
    const granted = isRecord(value.permissions) ? value.permissions : {};
    const allowed: Record<string, string> = { ...permissions, ...IMPLICIT_PERMISSIONS };
    const missing = Object.keys(permissions).filter((key) => granted[key] !== permissions[key]);
    const extra = Object.keys(granted).filter((key) => granted[key] !== allowed[key]);
    if (missing.length > 0 || extra.length > 0) {
      const parts = [
        ...(missing.length === 0 ? [] : [`missing or lower: ${missing.map((key) => `${key}:${permissions[key]}`).join(", ")}`]),
        ...(extra.length === 0 ? [] : [`not requested: ${extra.join(", ")}`]),
      ];
      throw new Error(`GitHub App installation token does not carry exactly the requested permissions (${parts.join("; ")}). `
        + "Grant the missing permissions to the App and approve them on the installation");
    }
    const scoped = Array.isArray(value.repositories) ? value.repositories : undefined;
    const scopedNames = scoped?.map((repository) => isRecord(repository) && typeof repository.full_name === "string" ? repository.full_name.toLowerCase() : undefined);
    const expectedNames = new Set(repositories.map((repo) => `${owner}/${repo}`.toLowerCase()));
    const scopedSet = new Set(scopedNames);
    if (scopedNames === undefined
      || scopedSet.size !== scopedNames.length
      || scopedSet.size !== expectedNames.size
      || ![...expectedNames].every((name) => scopedSet.has(name))) {
      throw new Error("GitHub App installation token is not scoped to exactly the requested repositories");
    }
    return { token: value.token, expires_at: value.expires_at };
  }
}

/** `issues:write, actions:read`: permission names and levels only. */
function describePermissions(permissions: GitHubPermissions): string {
  return Object.entries(permissions).map(([key, level]) => `${key}:${level}`).join(", ");
}

function base64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}
