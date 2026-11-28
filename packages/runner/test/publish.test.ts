import { execFileSync } from "node:child_process";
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

  it("never puts the token in any git argv, and gives it only to the push process", async () => {
    const fx = await fixture();
    const secret = freshToken();

    const { log } = await withShim(fx, () => publishBranch(optionsFor(fx, { credential: { token: secret, expiresAt: FUTURE } })));

    const lines = log.split("\n");
    let current = "";
    let sawPush = false;
    for (const line of lines) {
      if (line.startsWith("ARGV\t")) {
        current = line;
        expect(line).not.toContain(secret);
        if (line.includes("\tpush\t")) sawPush = true;
      } else if (line.startsWith("PUBLISH_TOKEN\t")) {
        const carries = line === `PUBLISH_TOKEN\t${secret}`;
        expect(carries).toBe(current.includes("\tpush\t"));
      }
    }
    expect(sawPush).toBe(true);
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

  it("refuses a local remote unless the test-only option is set", async () => {
    const fx = await fixture();

    expect(await codeOf(publishBranch(productionOptionsFor(fx)))).toBe("remote-refused");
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
