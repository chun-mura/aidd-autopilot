import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBranchBundle } from "../src/branch-bundle.js";
import { isProductionRemote, PublishError, publishBranch, type PublishOptions } from "../src/publish.js";
import {
  commitFile,
  git,
  installGitShim,
  makeRepository,
  readShimLog,
  removeDirectories,
  temporaryDirectory,
} from "./support/git-fixture.js";

const roots: string[] = [];
afterEach(() => removeDirectories(roots));

const BRANCH = "aidd/issue-7";
const FUTURE = "2099-01-01T00:00:00Z";
/** Refused on connect, so an HTTPS push fails locally and quickly. Its header env is still observable. */
const UNREACHABLE_HTTPS_REMOTE = "https://127.0.0.1:1/aidd-test/repo.git";
const freshToken = () => `AIDD_FAKE_SECRET_${Math.random().toString(36).slice(2, 12)}`;

interface Fixture {
  bundlePath: string;
  tip: string;
  remote: string;
  scratch: string;
}

/** A workspace with one branch commit, bundled, and an empty local bare remote. */
async function fixture(): Promise<Fixture> {
  const scratch = await temporaryDirectory(roots);
  const workspace = join(scratch, "work");
  const { base } = await makeRepository(workspace);
  git(workspace, ["checkout", "-q", "-b", BRANCH]);
  await commitFile(workspace, "src/feature.txt", "feature\n", "feature");
  const tip = git(workspace, ["rev-parse", "HEAD"]);
  const bundlePath = join(scratch, "branch.bundle");
  await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile: bundlePath });
  const remote = join(scratch, "remote.git");
  await mkdir(remote);
  git(remote, ["init", "-q", "--bare", "."]);
  return { bundlePath, tip, remote, scratch };
}

function optionsFor(fx: Fixture, overrides: Partial<PublishOptions> = {}): PublishOptions {
  return {
    bundlePath: fx.bundlePath,
    branch: BRANCH,
    expectedTip: fx.tip,
    remote: fx.remote,
    credential: { token: freshToken(), expiresAt: FUTURE },
    testing: { allowLocalRemote: true },
    ...overrides,
  };
}

/** Options without the test-only local remote switch, i.e. the production CLI shape. */
function productionOptionsFor(fx: Fixture, overrides: Partial<PublishOptions> = {}): PublishOptions {
  const { testing: _testing, ...rest } = optionsFor(fx, overrides);
  return rest;
}

/** Runs `action` with a git shim first on PATH, so every git call is logged. */
async function withShim<T>(fx: Fixture, action: () => Promise<T>): Promise<{ result: T | undefined; log: string }> {
  const shim = await installGitShim(fx.scratch);
  const previous = process.env.PATH;
  process.env.PATH = shim.PATH;
  try {
    const result = await action();
    return { result, log: await readShimLog(shim.logPath) };
  } finally {
    process.env.PATH = previous;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(PublishError);
  return (error as PublishError).code;
}

function refsOf(remote: string): string {
  return execFileSync("git", ["-C", remote, "for-each-ref", "--format=%(refname)"], { encoding: "utf8" }).trim();
}

describe("publishBranch", () => {
  it("pushes the bundle tip to the requested branch on a local bare remote", async () => {
    const fx = await fixture();

    const result = await publishBranch(optionsFor(fx));

    expect(result).toEqual({ branch: BRANCH, tip: fx.tip });
    expect(git(fx.remote, ["rev-parse", `refs/heads/${BRANCH}`])).toBe(fx.tip);
  });

  it("issues one push of exactly <tip>:refs/heads/<branch>, with no force, mirror, or tag flags", async () => {
    const fx = await fixture();

    const { log } = await withShim(fx, () => publishBranch(optionsFor(fx)));

    const pushes = log.split("\n").filter((line) => line.startsWith("ARGV\t") && line.includes("\tpush\t"));
    expect(pushes).toHaveLength(1);
    const argv = pushes[0]!.split("\t").slice(1);
    expect(argv.at(-1)).toBe(`${fx.tip}:refs/heads/${BRANCH}`);
    for (const forbidden of ["--force", "-f", "--mirror", "--tags", "--all", "--delete", "-d"]) {
      expect(argv).not.toContain(forbidden);
    }
    expect(argv.some((argument) => argument.startsWith("+") || argument.startsWith("--force"))).toBe(false);
  });

  it("refuses to push to main", async () => {
    const fx = await fixture();

    expect(await codeOf(publishBranch(optionsFor(fx, { branch: "main" })))).toBe("branch-refused");
    expect(refsOf(fx.remote)).toBe("");
  });

  it("refuses tags, other namespaces, and traversal", async () => {
    const fx = await fixture();

    for (const branch of ["refs/tags/v1", "v1.0", "feature/x", "aidd/../main", "aidd/", "aidd/x..y"]) {
      expect(await codeOf(publishBranch(optionsFor(fx, { branch })))).toBe("branch-refused");
    }
    expect(refsOf(fx.remote)).toBe("");
  });

  it("does not push when the bundle tip differs from the expected tip", async () => {
    const fx = await fixture();

    expect(await codeOf(publishBranch(optionsFor(fx, { expectedTip: "a".repeat(40) })))).toBe("tip-mismatch");
    expect(refsOf(fx.remote)).toBe("");
  });

  it("refuses an expired token before any git command runs", async () => {
    const fx = await fixture();

    const { log } = await withShim(fx, () => codeOf(publishBranch(optionsFor(fx, {
      credential: { token: freshToken(), expiresAt: "2020-01-01T00:00:00Z" },
    }))));

    expect(log).toBe("");
  });

  it("refuses an unparsable expiry and never falls back to another credential", async () => {
    const fx = await fixture();

    const { result, log } = await withShim(fx, () => codeOf(publishBranch(optionsFor(fx, {
      credential: { token: freshToken(), expiresAt: "next tuesday" },
    }))));

    expect(result).toBe("token-expiry-unparsable");
    expect(log).toBe("");
  });

  it("refuses an expiry without a timezone offset", async () => {
    const fx = await fixture();

    expect(await codeOf(publishBranch(optionsFor(fx, {
      credential: { token: freshToken(), expiresAt: "2099-01-01T00:00:00" },
    })))).toBe("token-expiry-unparsable");
  });

  it("refuses a malformed token without echoing it", async () => {
    const fx = await fixture();

    const error = await publishBranch(optionsFor(fx, {
      credential: { token: "AIDD_FAKE_SECRET_with space\nnewline", expiresAt: FUTURE },
    })).catch((caught: unknown) => caught);

    expect((error as PublishError).code).toBe("token-invalid");
    expect(String((error as Error).message)).not.toContain("AIDD_FAKE_SECRET");
  });

  it("never puts the token in any git argv or in a file, and gives it only to the push process", async () => {
    const fx = await fixture();
    const secret = freshToken();

    const { log } = await withShim(fx, () => publishBranch(optionsFor(fx, {
      remote: UNREACHABLE_HTTPS_REMOTE,
      testing: { allowRemote: UNREACHABLE_HTTPS_REMOTE },
      credential: { token: secret, expiresAt: FUTURE },
    })).catch(() => undefined));

    // The header is the only place the token is encoded. Git receives it through the environment
    // of the push process, scoped to the remote origin, never through an askpass file or argv.
    const encoded = Buffer.from(`x-access-token:${secret}`).toString("base64");
    expect(log).not.toContain(secret);
    expect(log).not.toContain("GIT_ASKPASS");
    expect(log).toContain(`ENV\tGIT_CONFIG_VALUE_1=Authorization: Basic ${encoded}`);
    let current = "";
    let sawPush = false;
    for (const line of log.split("\n")) {
      if (line.startsWith("ARGV\t")) {
        current = line;
        expect(line).not.toContain(encoded);
        if (line.includes("\tpush\t")) sawPush = true;
      } else if (line.includes(encoded)) {
        expect(current.includes("\tpush\t")).toBe(true);
        expect(line).toBe(`ENV\tGIT_CONFIG_VALUE_1=Authorization: Basic ${encoded}`);
      }
    }
    expect(sawPush).toBe(true);
  });

  it("passes the proxy settings to the push process and no other ambient variable", async () => {
    const fx = await fixture();
    const previous = { https: process.env.HTTPS_PROXY, other: process.env.AIDD_AMBIENT_TEST };
    process.env.HTTPS_PROXY = "http://proxy.example.invalid:3128";
    process.env.AIDD_AMBIENT_TEST = "must-not-leak";
    try {
      const { log } = await withShim(fx, () => publishBranch(optionsFor(fx)));

      const pushLines = log.split("\n").slice(log.split("\n").findIndex((line) => line.includes("\tpush\t")));
      expect(pushLines).toContain("ENV\tHTTPS_PROXY=http://proxy.example.invalid:3128");
      expect(log).not.toContain("must-not-leak");
    } finally {
      if (previous.https === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous.https;
      if (previous.other === undefined) delete process.env.AIDD_AMBIENT_TEST;
      else process.env.AIDD_AMBIENT_TEST = previous.other;
    }
  });

  it("does not leak the token into the error when the push is rejected", async () => {
    const fx = await fixture();
    // The remote already holds a diverged commit on the branch, so a non-force push is rejected.
    const seed = join(fx.scratch, "seed");
    await makeRepository(seed);
    git(seed, ["checkout", "-q", "-b", BRANCH]);
    const divergent = await commitFile(seed, "divergent.txt", "d\n", "divergent");
    git(seed, ["push", "-q", fx.remote, `${divergent}:refs/heads/${BRANCH}`]);
    const secret = freshToken();

    const error = await publishBranch(optionsFor(fx, { credential: { token: secret, expiresAt: FUTURE } }))
      .catch((caught: unknown) => caught);

    expect((error as PublishError).code).toBe("push-failed");
    expect(String((error as Error).message)).not.toContain(secret);
    expect(git(fx.remote, ["rev-parse", `refs/heads/${BRANCH}`])).toBe(divergent);
  });

  it("reports the HTTP status a remote returned for a rejected push, and nothing else from the response", async () => {
    const fx = await fixture();
    const server = createServer((_request, response) => {
      response.statusCode = 404;
      response.end("not here");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const remote = `http://127.0.0.1:${address.port}/aidd-test/repo.git`;
    const previous = { no: process.env.NO_PROXY, lower: process.env.no_proxy };
    process.env.NO_PROXY = "127.0.0.1";
    process.env.no_proxy = "127.0.0.1";
    try {
      const error = await publishBranch(optionsFor(fx, { remote, testing: { allowRemote: remote } }))
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PublishError);
      expect((error as PublishError).code).toBe("push-failed");
      expect((error as PublishError).httpStatus).toBe(404);
    } finally {
      server.close();
      if (previous.no === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = previous.no;
      if (previous.lower === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = previous.lower;
    }
  });

  it("refuses a local remote unless the test-only option is set", async () => {
    const fx = await fixture();

    expect(await codeOf(publishBranch(productionOptionsFor(fx)))).toBe("remote-refused");
  });
});

describe("publishBranch onto an existing branch (follow-up)", () => {
  /** The remote already has BRANCH at the workspace base; the bundle adds one commit on top of it. */
  async function followUpFixture(): Promise<Fixture & { base: string; workspace: string }> {
    const scratch = await temporaryDirectory(roots);
    const workspace = join(scratch, "work");
    const { base } = await makeRepository(workspace);
    const remote = join(scratch, "remote.git");
    await mkdir(remote);
    git(remote, ["init", "-q", "--bare", "."]);
    git(workspace, ["push", "-q", remote, `${base}:refs/heads/${BRANCH}`]);
    git(workspace, ["checkout", "-q", "-b", BRANCH]);
    await commitFile(workspace, "src/fix.txt", "fix\n", "fix");
    const tip = git(workspace, ["rev-parse", "HEAD"]);
    const bundlePath = join(scratch, "branch.bundle");
    await createBranchBundle({ workspace, baseSha: base, branch: BRANCH, outFile: bundlePath });
    return { bundlePath, tip, remote, scratch, base, workspace };
  }

  /** Moves the remote branch to a commit the bundle does not contain, as a person pushing meanwhile would. */
  async function moveRemote(fx: Fixture & { base: string; workspace: string }): Promise<string> {
    git(fx.workspace, ["checkout", "-q", "-b", "aidd/other", fx.base]);
    await commitFile(fx.workspace, "src/human.txt", "human\n", "human change");
    const moved = git(fx.workspace, ["rev-parse", "HEAD"]);
    git(fx.workspace, ["push", "-q", "--force", fx.remote, `${moved}:refs/heads/${BRANCH}`]);
    return moved;
  }

  const remoteTip = (remote: string) => git(remote, ["rev-parse", `refs/heads/${BRANCH}`]);

  it("fast-forwards the branch when the remote is still at the expected tip", async () => {
    const fx = await followUpFixture();

    await expect(publishBranch(optionsFor(fx, { expectedRemoteTip: fx.base }))).resolves.toEqual({ branch: BRANCH, tip: fx.tip });
    expect(remoteTip(fx.remote)).toBe(fx.tip);
  });

  it("refuses with branch-moved, and pushes nothing, when the remote branch moved", async () => {
    const fx = await followUpFixture();
    const moved = await moveRemote(fx);

    expect(await codeOf(publishBranch(optionsFor(fx, { expectedRemoteTip: fx.base })))).toBe("branch-moved");
    expect(remoteTip(fx.remote)).toBe(moved);
  });

  it("refuses with branch-moved when the remote branch is gone", async () => {
    const fx = await followUpFixture();
    git(fx.remote, ["update-ref", "-d", `refs/heads/${BRANCH}`]);

    expect(await codeOf(publishBranch(optionsFor(fx, { expectedRemoteTip: fx.base })))).toBe("branch-moved");
    expect(refsOf(fx.remote)).toBe("");
  });

  it("is still refused by the remote when the push would not fast-forward", async () => {
    const fx = await followUpFixture();
    const moved = await moveRemote(fx);

    expect(await codeOf(publishBranch(optionsFor(fx)))).toBe("push-failed");
    expect(remoteTip(fx.remote)).toBe(moved);
  });

  it("refuses a malformed expected remote tip before any git command", async () => {
    const fx = await followUpFixture();
    expect(await codeOf(publishBranch(optionsFor(fx, { expectedRemoteTip: "main" })))).toBe("invalid-input");
  });
});

describe("isProductionRemote", () => {
  it("accepts only https://github.com/<owner>/<repo>.git", () => {
    expect(isProductionRemote("https://github.com/owner/repo.git")).toBe(true);
    expect(isProductionRemote("https://github.com/owner/re.po-1.git")).toBe(true);
    expect(isProductionRemote("https://github.com/owner/repo")).toBe(false);
    expect(isProductionRemote("git@github.com:owner/repo.git")).toBe(false);
    expect(isProductionRemote("http://github.com/owner/repo.git")).toBe(false);
    expect(isProductionRemote("https://x-access-token:AIDD_FAKE@github.com/owner/repo.git")).toBe(false);
    expect(isProductionRemote("https://example.com/owner/repo.git")).toBe(false);
    expect(isProductionRemote("https://github.com/owner/repo.git?x=1")).toBe(false);
    expect(isProductionRemote("file:///tmp/evil.git")).toBe(false);
  });

  it("is enforced by publishBranch before any git command", async () => {
    const fx = await fixture();
    const remotes = ["git@github.com:owner/repo.git", "https://example.com/owner/repo.git", "file:///tmp/evil.git"];

    for (const remote of remotes) {
      expect(await codeOf(publishBranch(productionOptionsFor(fx, { remote })))).toBe("remote-refused");
    }
  });
});
