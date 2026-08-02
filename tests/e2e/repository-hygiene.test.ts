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
    "%s distinguishes controller and runner tokens and inherited ruleset access",
    (document) => {
      const contents = readFileSync(new URL(`../../${document}`, import.meta.url), "utf8");

      expect(contents).toMatch(/controller[^\n]*(?:fine-grained )?PAT/i);
      expect(contents).toMatch(/runner[^\n]*(?:separate|専用の別) PAT/i);
      expect(contents).toMatch(
        /(?:inherited|継承)[\s\S]{0,200}(?:write access[\s\S]{0,60}parent|親 ruleset[\s\S]{0,60}write access)/i,
      );
      expect(contents).toMatch(
        /(?:cover[\s\S]{0,80}repository-level rulesets? only|対象とするのは repository-level ruleset だけ)/i,
      );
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
