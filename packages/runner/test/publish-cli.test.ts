import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLISH_EXIT, runPublishCli } from "../src/publish-cli.js";
import { removeDirectories } from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  return removeDirectories(roots);
});

const FAKE = `AIDD_FAKE_SECRET_${"cli".repeat(4)}`;
const BRANCH = "aidd/issue-7";
const TIP = "b".repeat(40);
const LOCAL_REMOTE = "/private/nonexistent/aidd-test/remote.git";

function envelope(overrides: Record<string, unknown> = {}): Readable {
  const value = { schema: "aidd-runner-secrets/v1", token: FAKE, expires_at: "2099-01-01T00:00:00Z", ...overrides };
  return Readable.from([Buffer.from(`${JSON.stringify(value)}\n`)]);
}

function argvFor(remote: string, extra: string[] = []): string[] {
  return ["--bundle", "/nonexistent/aidd-test/branch.bundle", "--branch", BRANCH, "--expected-tip", TIP, "--remote", remote, ...extra];
}

/** Captures everything the CLI writes to stdout and stderr. */
function capture(): { output: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { output: () => chunks.join("") };
}

describe("runPublishCli", () => {
  it("refuses a non-GitHub remote with exit 1 and no token in any output", async () => {
    const out = capture();
    const argv = argvFor(LOCAL_REMOTE);

    const code = await runPublishCli(argv, envelope());

    expect(code).toBe(PUBLISH_EXIT.refused);
    expect(JSON.parse(out.output().trim().split("\n")[0]!)).toEqual({ status: "refused", code: "remote-refused" });
    expect(out.output()).not.toContain(FAKE);
    expect(argv.join(" ")).not.toContain(FAKE);
  });

  it("refuses an https remote on another host", async () => {
    const out = capture();

    const code = await runPublishCli(argvFor("https://example.com/owner/repo.git"), envelope());

    expect(code).toBe(PUBLISH_EXIT.refused);
    expect(out.output()).toContain("remote-refused");
    expect(out.output()).not.toContain(FAKE);
  });

  it("refuses an expired token with exit 1 and no token in output", async () => {
    const out = capture();

    const code = await runPublishCli(argvFor("https://github.com/owner/repo.git"), envelope({ expires_at: "2020-01-01T00:00:00Z" }));

    expect(code).toBe(PUBLISH_EXIT.refused);
    expect(out.output()).toContain("token-expired");
    expect(out.output()).not.toContain(FAKE);
  });

  it("treats a malformed credential line as an input error with exit 2 and no echo", async () => {
    const out = capture();
    const stdin = Readable.from([Buffer.from(`{"schema":"aidd-runner-secrets/v1","token":"${FAKE}",\n`)]);

    const code = await runPublishCli(argvFor("https://github.com/owner/repo.git"), stdin);

    expect(code).toBe(PUBLISH_EXIT.usage);
    expect(out.output()).not.toContain(FAKE);
  });

  it("treats a credential missing expires_at as an input error without echoing the token", async () => {
    const out = capture();
    const stdin = Readable.from([Buffer.from(`${JSON.stringify({ schema: "aidd-runner-secrets/v1", token: FAKE })}\n`)]);

    const code = await runPublishCli(argvFor("https://github.com/owner/repo.git"), stdin);

    expect(code).toBe(PUBLISH_EXIT.usage);
    expect(out.output()).toContain("expires_at");
    expect(out.output()).not.toContain(FAKE);
  });

  it("exits 2 on missing flags, unknown flags, and the test-only remote switch", async () => {
    capture();

    expect(await runPublishCli(["--branch", BRANCH], envelope())).toBe(PUBLISH_EXIT.usage);
    expect(await runPublishCli([...argvFor("https://github.com/owner/repo.git"), "--force"], envelope())).toBe(PUBLISH_EXIT.usage);
    expect(await runPublishCli([...argvFor("https://github.com/owner/repo.git"), "--allow-local-remote", "1"], envelope())).toBe(PUBLISH_EXIT.usage);
  });

  it("takes an optional expected remote tip and validates it before any git command", async () => {
    const out = capture();

    const code = await runPublishCli(argvFor("https://github.com/owner/repo.git", ["--expected-remote-tip", "main"]), envelope());

    expect(code).toBe(PUBLISH_EXIT.usage);
    expect(JSON.parse(out.output().trim().split("\n")[0]!)).toEqual({ status: "refused", code: "invalid-input" });
  });

  it("never accepts the test-only local remote option from the command line", async () => {
    const out = capture();

    const code = await runPublishCli(argvFor(LOCAL_REMOTE, ["--testing", "allowLocalRemote"]), envelope());

    expect(code).toBe(PUBLISH_EXIT.usage);
    expect(out.output()).not.toContain(FAKE);
  });
});
