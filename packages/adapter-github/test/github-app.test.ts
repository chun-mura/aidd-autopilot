import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CONTROLLER_PERMISSIONS,
  GitHubApp,
  OctokitGitHubTransport,
  RUNNER_PERMISSIONS,
} from "../src/github-issue-source.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const NOW = new Date("2026-11-30T00:00:00.000Z");
const IN_ONE_HOUR = "2026-11-30T01:00:00Z";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Answers the access-token endpoint the way GitHub does, echoing the requested scope unless told otherwise. */
class FakeGitHub {
  readonly calls: Call[] = [];
  minted = 0;
  status = 201;
  override: Record<string, unknown> = {};
  expiresAt = IN_ONE_HOUR;
  revokeStatus = 204;

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body === undefined || init.body === null ? undefined : JSON.parse(String(init.body)) as unknown;
    this.calls.push({ url, method: init?.method ?? "GET", headers, body });
    if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) {
      if (this.status !== 201) return new Response(JSON.stringify({ message: "nope ghs_should_not_leak" }), { status: this.status });
      this.minted += 1;
      const request = body as { repositories: string[]; permissions: Record<string, string> };
      return new Response(JSON.stringify({
        token: `ghs_token${this.minted}`,
        expires_at: this.expiresAt,
        permissions: { ...request.permissions, metadata: "read" },
        repository_selection: "selected",
        repositories: request.repositories.map((name) => ({ name, full_name: `${url.includes("/77/") ? "acme" : "other"}/${name}` })),
        ...this.override,
      }), { status: 201, headers: { "content-type": "application/json" } });
    }
    if (url === "https://api.github.com/installation/token") return new Response(null, { status: this.revokeStatus });
    if (url.startsWith("https://api.github.com/repos/")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  };
}

function app(github: FakeGitHub, now: () => Date = () => NOW, loadKey: () => Promise<KeyObject> = async () => privateKey): GitHubApp {
  return new GitHubApp({
    appId: 123,
    privateKey: loadKey,
    installations: { acme: 77, other: 88 },
    repositories: ["acme/widgets", "acme/gadgets", "other/tools"],
    fetch: github.fetch,
    now,
  });
}

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("GitHubApp", () => {
  it("signs an RS256 app JWT that GitHub accepts: issuer, backdated iat, and an expiry under ten minutes", async () => {
    const jwt = await app(new FakeGitHub()).appJwt();
    const [header, payload, signature] = jwt.split(".");

    expect(decodeSegment(header!)).toEqual({ alg: "RS256", typ: "JWT" });
    const now = NOW.getTime() / 1000;
    expect(decodeSegment(payload!)).toEqual({ iss: "123", iat: now - 60, exp: now + 540 });
    expect(verify("sha256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
  });

  it("mints the runner credential for one repository with contents write only", async () => {
    const github = new FakeGitHub();

    const credential = await app(github).mintRunnerCredential("acme/widgets");

    expect(credential).toEqual({ token: "ghs_token1", expires_at: IN_ONE_HOUR });
    expect(github.calls).toHaveLength(1);
    const call = github.calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://api.github.com/app/installations/77/access_tokens");
    expect(call.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(call.body).toEqual({ repositories: ["widgets"], permissions: { contents: "write" } });
    expect(RUNNER_PERMISSIONS).toEqual({ contents: "write" });
  });

  it("mints a fresh runner credential on every call, never from the controller cache", async () => {
    const github = new FakeGitHub();
    const subject = app(github);

    await subject.controllerToken("acme");
    const first = await subject.mintRunnerCredential("acme/widgets");
    const second = await subject.mintRunnerCredential("acme/widgets");

    expect(first.token).not.toBe(second.token);
    expect(github.minted).toBe(3);
  });

  it.each([
    ["a permission it did not ask for", { permissions: { contents: "write", metadata: "read", issues: "write" } }],
    ["a weaker permission than requested", { permissions: { contents: "read", metadata: "read" } }],
    ["another repository", { repositories: [{ name: "gadgets", full_name: "acme/gadgets" }] }],
    ["more than one repository", { repositories: [{ name: "widgets", full_name: "acme/widgets" }, { name: "gadgets", full_name: "acme/gadgets" }] }],
    ["no repository list", { repositories: undefined, repository_selection: "all" }],
    ["the same repository twice", { repositories: [{ name: "widgets", full_name: "acme/widgets" }, { name: "widgets", full_name: "acme/widgets" }] }],
    ["a malformed token", { token: "has spaces" }],
  ])("refuses a runner token whose response grants %s", async (_, override) => {
    const github = new FakeGitHub();
    github.override = override;

    await expect(app(github).mintRunnerCredential("acme/widgets")).rejects.toThrow(/GitHub App/);
  });

  it("accepts a token whose response omits the implicit metadata read", async () => {
    const github = new FakeGitHub();
    github.override = { permissions: { contents: "write" } };

    await expect(app(github).mintRunnerCredential("acme/widgets")).resolves.toMatchObject({ token: "ghs_token1" });
  });

  it("refuses a controller token whose repositories repeat one name instead of naming each requested one", async () => {
    const github = new FakeGitHub();
    github.override = { repositories: [{ name: "widgets", full_name: "acme/widgets" }, { name: "widgets", full_name: "acme/widgets" }] };

    await expect(app(github).controllerToken("acme")).rejects.toThrow("repositories");
  });

  it("reads the private key only when a token is first needed, keeps it, and tries again after a failed read", async () => {
    const github = new FakeGitHub();
    let reads = 0;
    let broken = true;
    const subject = app(github, () => NOW, async () => {
      reads += 1;
      if (broken) throw new Error("github_app.private_key_path must be owner-only");
      return privateKey;
    });
    expect(reads).toBe(0);

    await expect(subject.mintRunnerCredential("acme/widgets")).rejects.toThrow("owner-only");
    expect(github.calls).toHaveLength(0);
    broken = false;
    await subject.mintRunnerCredential("acme/widgets");
    await subject.mintRunnerCredential("acme/widgets");

    expect(reads).toBe(2);
  });

  it("revokes an installation token with that token, and reports a refusal by status only", async () => {
    const github = new FakeGitHub();
    const subject = app(github);

    await subject.revokeInstallationToken("ghs_token9");

    expect(github.calls.at(-1)).toMatchObject({ url: "https://api.github.com/installation/token", method: "DELETE", headers: { authorization: "token ghs_token9" } });
    github.revokeStatus = 401;
    const error = await subject.revokeInstallationToken("ghs_token9").then(() => new Error("revoked"), (caught: unknown) => caught as Error);
    expect(error.message).toContain("HTTP 401");
    expect(error.message).not.toContain("ghs_token9");
  });

  it("refuses an installation token that has already expired or has no valid expiry", async () => {
    const github = new FakeGitHub();
    github.expiresAt = "2026-11-29T23:59:00Z";
    await expect(app(github).mintRunnerCredential("acme/widgets")).rejects.toThrow("expired");
    github.expiresAt = "soon";
    await expect(app(github).mintRunnerCredential("acme/widgets")).rejects.toThrow("expiry");
  });

  it("reports a refused mint by HTTP status only, never with the response body", async () => {
    const github = new FakeGitHub();
    github.status = 422;

    const error = await app(github).mintRunnerCredential("acme/widgets").then(() => new Error("minted"), (caught: unknown) => caught as Error);

    expect(error.message).toContain("HTTP 422");
    expect(error.message).not.toContain("ghs_should_not_leak");
  });

  it("names the requested permissions and the approval step when an installation has not granted them (HTTP 422)", async () => {
    const github = new FakeGitHub();
    github.status = 422;

    const error = await app(github).controllerToken("acme").then(() => new Error("minted"), (caught: unknown) => caught as Error);

    expect(error.message).toContain("actions:read");
    expect(error.message).toContain("approve the new permissions on the installation");
    expect(error.message).not.toContain("ghs_should_not_leak");
  });

  it("names the permission a controller token lacks when GitHub grants less than requested", async () => {
    const github = new FakeGitHub();
    github.override = { permissions: { issues: "write", pull_requests: "write", contents: "read", administration: "write", metadata: "read" } };

    await expect(app(github).controllerToken("acme")).rejects.toThrow("missing or lower: actions:read");
  });

  it("refuses a repository or owner that the configuration does not list", async () => {
    const github = new FakeGitHub();
    await expect(app(github).mintRunnerCredential("acme/unlisted")).rejects.toThrow("not configured");
    await expect(app(github).controllerToken("stranger")).rejects.toThrow("installation");
    expect(github.calls).toHaveLength(0);
  });

  it("scopes the controller token to the configured repositories of that installation with the controller permissions", async () => {
    const github = new FakeGitHub();

    await expect(app(github).controllerToken("acme")).resolves.toBe("ghs_token1");

    expect(github.calls[0]!.url).toBe("https://api.github.com/app/installations/77/access_tokens");
    expect(github.calls[0]!.body).toEqual({ repositories: ["widgets", "gadgets"], permissions: CONTROLLER_PERMISSIONS });
    expect(CONTROLLER_PERMISSIONS).toEqual({
      issues: "write",
      pull_requests: "write",
      contents: "read",
      administration: "write",
      actions: "read",
    });
  });

  it("reads the bot login from GET /app once, and reads again after a failure", async () => {
    const github = new FakeGitHub();
    let status = 500;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input) !== "https://api.github.com/app") return github.fetch(input, init);
      github.calls.push({ url: String(input), method: "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()), body: undefined });
      return new Response(JSON.stringify({ slug: "aidd-autopilot" }), { status });
    };
    const subject = new GitHubApp({ appId: 123, privateKey: async () => privateKey, installations: { acme: 77 }, repositories: ["acme/widgets"], fetch, now: () => NOW });

    await expect(subject.botLogin()).rejects.toThrow("HTTP 500");
    status = 200;
    await expect(subject.botLogin()).resolves.toBe("aidd-autopilot[bot]");
    await expect(subject.botLogin()).resolves.toBe("aidd-autopilot[bot]");
    expect(github.calls.filter((call) => call.url === "https://api.github.com/app")).toHaveLength(2);
    expect(github.calls.at(-1)!.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("caches the controller token in memory until it is within the refresh margin of its expiry", async () => {
    const github = new FakeGitHub();
    let now = NOW;
    const subject = app(github, () => now);

    expect(await subject.controllerToken("acme")).toBe("ghs_token1");
    now = new Date("2026-11-30T00:49:00Z");
    expect(await subject.controllerToken("acme")).toBe("ghs_token1");
    now = new Date("2026-11-30T00:51:00Z");
    github.expiresAt = "2026-11-30T01:51:00Z";
    expect(await subject.controllerToken("acme")).toBe("ghs_token2");
    expect(await subject.controllerToken("other")).toBe("ghs_token3");
  });

  it("mints one controller token for concurrent first requests and retries after a failed mint", async () => {
    const github = new FakeGitHub();
    const subject = app(github);
    github.status = 500;
    await expect(subject.controllerToken("acme")).rejects.toThrow("HTTP 500");
    github.status = 201;

    const tokens = await Promise.all([subject.controllerToken("acme"), subject.controllerToken("acme")]);

    expect(tokens).toEqual(["ghs_token1", "ghs_token1"]);
    expect(github.minted).toBe(1);
  });
});

describe("OctokitGitHubTransport", () => {
  it("authenticates each request with the token for the request's owner", async () => {
    const github = new FakeGitHub();
    const owners: string[] = [];
    const transport = new OctokitGitHubTransport({
      token: async (owner) => { owners.push(owner); return `ghs_for_${owner}`; },
      fetch: github.fetch,
    });

    await transport.request({ method: "GET", path: "/repos/{owner}/{repo}", parameters: { owner: "acme", repo: "widgets" } });

    expect(owners).toEqual(["acme"]);
    expect(github.calls[0]!.headers.authorization).toBe("token ghs_for_acme");
  });

  it("refuses a request that names no owner, so it cannot pick a credential", async () => {
    const transport = new OctokitGitHubTransport({ token: async () => "unused", fetch: new FakeGitHub().fetch });

    await expect(transport.request({ method: "GET", path: "/user", parameters: {} })).rejects.toThrow("owner");
  });
});
