import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Every `aidd:<name>` and `superpowers:<name>` reference in the workflow package (prompts, code, and tests)
// must name something the vendored plugin actually provides: a skill (skills/<name>/SKILL.md), a command
// (commands/<name>.md), or an agent (agents/<name>.md). The vendored tree is the one the runner image
// installs, so a rename in either direction fails here before a model run can hit it.

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const workflowRoot = join(repositoryRoot, "packages/workflow-aidd");
const vendorRoot = join(repositoryRoot, "image/vendor");
// aidd:size-S / -M / -L and the state labels (aidd:run, aidd:split-proposed, ...) are GitHub labels, not plugin
// assets, so they are not references.
const REFERENCE = /(?<![A-Za-z0-9_-])(aidd|superpowers):(?!size-[SML]\b|(?:run|running|needs-info|blocked|done|split-proposed)(?![a-z0-9-]))([a-z][a-z0-9-]*)/g;
const SCANNED = [".md", ".ts"];

function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const absolute = join(directory, entry);
    if (entry === "node_modules" || entry === "dist") return [];
    if (statSync(absolute).isDirectory()) return filesUnder(absolute);
    return SCANNED.some((extension) => entry.endsWith(extension)) ? [absolute] : [];
  });
}

interface Reference {
  plugin: string;
  name: string;
  file: string;
}

function collectReferences(): Reference[] {
  const found: Reference[] = [];
  for (const file of filesUnder(workflowRoot)) {
    for (const match of readFileSync(file, "utf8").matchAll(REFERENCE)) {
      found.push({ plugin: match[1]!, name: match[2]!, file: relative(repositoryRoot, file) });
    }
  }
  return found;
}

function resolves(plugin: string, name: string): boolean {
  const base = join(vendorRoot, plugin);
  return (
    existsSync(join(base, "skills", name, "SKILL.md")) ||
    existsSync(join(base, "commands", `${name}.md`)) ||
    existsSync(join(base, "agents", `${name}.md`))
  );
}

describe("workflow-aidd references to vendored plugins", () => {
  const references = collectReferences();

  it("finds references to both vendored plugins, so the scan itself is not vacuous", () => {
    expect(references.some((reference) => reference.plugin === "aidd")).toBe(true);
    expect(references.some((reference) => reference.plugin === "superpowers")).toBe(true);
  });

  it("resolves every aidd: and superpowers: reference to a skill, command, or agent in the vendored tree", () => {
    const unresolved = references
      .filter((reference) => !resolves(reference.plugin, reference.name))
      .map((reference) => `${reference.plugin}:${reference.name} in ${reference.file}`);

    expect(unresolved).toEqual([]);
  });
});
