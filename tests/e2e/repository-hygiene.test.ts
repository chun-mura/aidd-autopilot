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
