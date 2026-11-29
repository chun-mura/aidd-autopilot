import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

describe("repository ignore rules", () => {
  it("ignores cutover evidence only at the repository root", () => {
    expect(isIgnored(".cutover-data/evidence.json")).toBe(true);
    expect(isIgnored("fixtures/.cutover-data/evidence.json")).toBe(false);
  });
});

describe("credential documentation", () => {
  it.each(["README.md", "CLAUDE.md"])(
    "%s describes the GitHub App credentials and inherited ruleset access",
    (document) => {
      const contents = readFileSync(new URL(`../../${document}`, import.meta.url), "utf8");

      expect(contents).not.toMatch(/controller_github_token|runner_github_token/);
      expect(contents).toMatch(/GitHub App/);
      expect(contents).toMatch(/owner-only/);
      expect(contents).toMatch(/repositories: \[<repo>\]/);
      expect(contents).toMatch(/(?:permissions: \{ ?"?contents"?: "write" ?\})/);
      expect(contents).toMatch(/Administration[^\n]*(?:write|Read and write)/i);
      expect(contents).toMatch(/(?:inherited from an organization|継承した ruleset)[\s\S]{0,200}(?:organization Administration|Organization の Administration)/i);
    },
  );
});

function isIgnored(path: string): boolean {
  const result = spawnSync("git", ["check-ignore", "--quiet", "--no-index", "--", path], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (result.error !== undefined) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git check-ignore failed (${result.status}): ${result.stderr}`);
}
