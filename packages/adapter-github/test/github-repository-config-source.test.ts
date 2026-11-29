import { describe, expect, it } from "vitest";
import { GitHubRepositoryConfigSource, type GitHubRequest, type GitHubTransport } from "../src/github-issue-source.js";

class ContentsTransport implements GitHubTransport {
  readonly requests: GitHubRequest[] = [];
  defaultBranch: unknown = "trunk";
  contents: unknown = undefined;
  contentsError: unknown = undefined;
  listing: unknown = [{ name: "autopilot.json", type: "file", sha: "blob-1" }];

  async request<T>(request: GitHubRequest): Promise<T> {
    this.requests.push(request);
    if (request.path === "/repos/{owner}/{repo}") return { default_branch: this.defaultBranch } as T;
    if (request.path === "/repos/{owner}/{repo}/contents/.aidd/autopilot.json") {
      if (this.contentsError !== undefined) throw this.contentsError;
      return this.contents as T;
    }
    if (request.path === "/repos/{owner}/{repo}/contents/.aidd") return this.listing as T;
    throw new Error(`unexpected request ${request.path}`);
  }
}

function statusError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

function fileContents(text: string | Buffer, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  return { type: "file", sha: "blob-1", size: bytes.length, encoding: "base64", content: bytes.toString("base64"), ...overrides };
}

describe("GitHubRepositoryConfigSource", () => {
  it("reads the file from the default branch without a ref", async () => {
    const http = new ContentsTransport();
    http.contents = fileContents("{\"schema_version\":1}");
    const source = new GitHubRepositoryConfigSource({ transport: http });

    await expect(source.read("acme/widgets")).resolves.toEqual({
      default_branch: "trunk",
      file: { kind: "present", blob_sha: "blob-1", text: "{\"schema_version\":1}" },
    });
    const contentsRequest = http.requests.find((request) => request.path.includes("/contents/"));
    expect(contentsRequest).toEqual({
      method: "GET",
      path: "/repos/{owner}/{repo}/contents/.aidd/autopilot.json",
      parameters: { owner: "acme", repo: "widgets" },
    });
  });

  it("rejects a symlink that the contents endpoint resolved to its target", async () => {
    const http = new ContentsTransport();
    http.contents = fileContents("{\"schema_version\":1}");
    http.listing = [{ name: "autopilot.json", type: "symlink", sha: "link-1" }];

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets")).resolves.toEqual({
      default_branch: "trunk",
      file: { kind: "invalid", blob_sha: "link-1", reason: ".aidd/autopilot.json is a symlink, not a regular file" },
    });
    const listingRequest = http.requests.find((request) => request.path === "/repos/{owner}/{repo}/contents/.aidd");
    expect(listingRequest).toEqual({ method: "GET", path: "/repos/{owner}/{repo}/contents/.aidd", parameters: { owner: "acme", repo: "widgets" } });
    expect(listingRequest?.parameters).not.toHaveProperty("ref");
  });

  it("treats a file response for a different path as a symlink", async () => {
    const http = new ContentsTransport();
    http.contents = fileContents("{}", { path: "elsewhere/target.json" });

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets")).resolves.toMatchObject({
      file: { kind: "invalid", reason: ".aidd/autopilot.json is a symlink, not a regular file" },
    });
  });

  it("fails when the directory listing lacks the entry or is malformed", async () => {
    const http = new ContentsTransport();
    http.contents = fileContents("{}");
    const source = new GitHubRepositoryConfigSource({ transport: http });

    http.listing = [{ name: "other.json", type: "file", sha: "x" }];
    await expect(source.read("acme/widgets")).rejects.toThrow("GitHub returned");
    http.listing = { not: "an array" };
    await expect(source.read("acme/widgets")).rejects.toThrow("GitHub returned");
  });

  it("treats 404 as an absent file", async () => {
    const http = new ContentsTransport();
    http.contentsError = statusError(404);

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets"))
      .resolves.toEqual({ default_branch: "trunk", file: { kind: "absent" } });
  });

  it("fails on other errors instead of treating them as absent", async () => {
    const http = new ContentsTransport();
    http.contentsError = statusError(403);

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets"))
      .rejects.toThrow("Cannot read .aidd/autopilot.json from acme/widgets");
  });

  it("treats the 403 too_large answer for files over 1 MB as an invalid config", async () => {
    const http = new ContentsTransport();
    http.contentsError = Object.assign(new Error("HTTP 403"), {
      status: 403,
      response: { data: { errors: [{ code: "too_large", field: "data", resource: "Blob" }] } },
    });

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets")).resolves.toEqual({
      default_branch: "trunk",
      file: { kind: "invalid", blob_sha: null, reason: ".aidd/autopilot.json is larger than 65536 bytes" },
    });
  });

  it.each([
    ["without sha", fileContents("{}", { sha: undefined })],
    ["with encoding none", fileContents("{}", { encoding: "none" })],
    ["without size", fileContents("{}", { size: undefined })],
  ])("fails on a contents response %s", async (_name, contents) => {
    const http = new ContentsTransport();
    http.contents = contents;

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets")).rejects.toThrow("GitHub returned");
  });

  it("fails when the repository has no default branch", async () => {
    const http = new ContentsTransport();
    http.defaultBranch = "";

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets"))
      .rejects.toThrow("GitHub returned no default branch for acme/widgets");
  });

  it.each([
    ["a directory", [] as unknown, { kind: "invalid", blob_sha: null, reason: ".aidd/autopilot.json is a directory, not a file" }],
    ["a symlink", { type: "symlink", sha: "s1", size: 4 }, { kind: "invalid", blob_sha: "s1", reason: ".aidd/autopilot.json is a symlink, not a regular file" }],
    ["a submodule", { type: "submodule", sha: "s2", size: 0 }, { kind: "invalid", blob_sha: "s2", reason: ".aidd/autopilot.json is a submodule, not a regular file" }],
  ])("rejects %s", async (_name, contents, expected) => {
    const http = new ContentsTransport();
    http.contents = contents;

    await expect(new GitHubRepositoryConfigSource({ transport: http }).read("acme/widgets"))
      .resolves.toEqual({ default_branch: "trunk", file: expected });
  });

  it("accepts exactly 64 KiB and rejects one byte more", async () => {
    const http = new ContentsTransport();
    const source = new GitHubRepositoryConfigSource({ transport: http });
    http.contents = fileContents(" ".repeat(65536));
    await expect(source.read("acme/widgets")).resolves.toMatchObject({ file: { kind: "present" } });

    http.contents = fileContents(" ".repeat(65537));
    await expect(source.read("acme/widgets")).resolves.toMatchObject({
      file: { kind: "invalid", blob_sha: "blob-1", reason: ".aidd/autopilot.json is larger than 65536 bytes" },
    });
  });

  it("rejects a byte order mark and invalid UTF-8", async () => {
    const http = new ContentsTransport();
    const source = new GitHubRepositoryConfigSource({ transport: http });
    http.contents = fileContents(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]));
    await expect(source.read("acme/widgets")).resolves.toMatchObject({
      file: { kind: "invalid", reason: ".aidd/autopilot.json starts with a byte order mark" },
    });

    http.contents = fileContents(Buffer.from([0x7b, 0xff, 0x7d]));
    await expect(source.read("acme/widgets")).resolves.toMatchObject({
      file: { kind: "invalid", reason: ".aidd/autopilot.json is not valid UTF-8" },
    });
  });
});
