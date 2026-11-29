# Repository config (`.aidd/autopilot.json`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each target repository declare its base branch and (lower) task limits in `.aidd/autopilot.json` on its default branch, and make the workspace base, the PR base, and the ruleset check use that one branch.

**Architecture:** `contracts` defines and validates the file. `core` resolves it against host limits (pure function) and holds a per-tick table. `adapter-github` reads the file from the default branch through the Contents API. The controller app loads the table once per tick in the dispatch gate, checks rulesets on the resolved branch, and the core `Controller` pins the resolved values into the request and RunRecord, blocks Issues whose repository config is invalid, and publishes PRs against the pinned base.

**Tech Stack:** TypeScript (strict, `exactOptionalPropertyTypes`), ajv, vitest, @octokit/core.

**Spec:** `docs/superpowers/specs/2026-11-29-repository-config-design.md` (Issue #16)

## Global Constraints

- File path in target repositories: `.aidd/autopilot.json`. Read only from the **default branch** (Contents API without `ref`).
- `schema_version` must be `1`. Unknown keys (top level and `limits`) are rejected.
- Max file size: 65536 bytes (64 KiB). Only `type: "file"` is accepted; directory, symlink, submodule are invalid. UTF-8 only; a BOM is invalid.
- Each declared limit must be `<=` the host value; equal is accepted; larger is an error (never clamped).
- Invalid config ⇒ the Issue is blocked with the reasons; idempotency key `repository-config:<repository>:<issue_number>:<blob_sha or "none">`.
- Absent file ⇒ base = default branch, limits = host limits, `blob_sha: null`.
- Old requests/records without `workspace.base_branch`: workspace uses the remote default branch, PR base is `"main"` (today's behavior).
- Controller is the only component that mutates GitHub. The host never checks out or writes the source tree.
- Every commit message ends with `Refs #16` and the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run all commands from the worktree root `.claude/worktrees/repo-config`.

---

### Task 1: Repository config contract and optional request base branch

**Files:**
- Modify: `packages/contracts/src/schemas.ts`
- Modify: `packages/contracts/src/validate.ts`
- Modify: `packages/contracts/src/index.ts`
- Test: `packages/contracts/test/contracts.test.ts`

**Interfaces:**
- Produces: `repositoryConfigSchema`, `type RepositoryConfig`, `validateRepositoryConfig(value: unknown): ValidationResult<RepositoryConfig>`; `RunRequest["workspace"]` gains optional `base_branch?: string`.

- [ ] **Step 1: Write the failing tests** — append to `packages/contracts/test/contracts.test.ts` (add `validateRepositoryConfig` to the existing import from `../src/index.js`):

```ts
describe("repository config contract", () => {
  it("accepts a minimal version 1 config", () => {
    expect(validateRepositoryConfig({ schema_version: 1 })).toEqual({ ok: true, value: { schema_version: 1 } });
  });

  it("accepts a base branch and partial limits", () => {
    expect(validateRepositoryConfig({ schema_version: 1, base_branch: "develop", limits: { max_usd: 5 } }))
      .toMatchObject({ ok: true });
  });

  it("rejects unknown keys and names them", () => {
    const result = validateRepositoryConfig({ schema_version: 1, setup: [], limits: { max_tokens: 1 } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(expect.arrayContaining([
      "/ must NOT have additional properties (setup)",
      "/limits must NOT have additional properties (max_tokens)",
    ]));
  });

  it("rejects other schema versions and out-of-range limits", () => {
    expect(validateRepositoryConfig({ schema_version: 2 }).ok).toBe(false);
    expect(validateRepositoryConfig({}).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, base_branch: "" }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_attempts: 0 } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_wall_clock_seconds: 1.5 } }).ok).toBe(false);
    expect(validateRepositoryConfig({ schema_version: 1, limits: { max_usd: -1 } }).ok).toBe(false);
  });
});

describe("run request base branch", () => {
  const request = {
    schema_version: 1,
    run_id: "run-1",
    task: { provider: "github", repository: "o/r", issue_number: 7 },
    issue_context: { title: "x", body: "", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
    workspace: { branch: "aidd/issue-7", artifact_dir: "/artifacts" },
  };

  it("accepts an optional non-empty base branch", () => {
    expect(validateRunRequest({ ...request, workspace: { ...request.workspace, base_branch: "develop" } })).toMatchObject({ ok: true });
    expect(validateRunRequest({ ...request, workspace: { ...request.workspace, base_branch: "" } }).ok).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run --workspace vitest.workspace.ts packages/contracts`
Expected: FAIL (`validateRepositoryConfig` is not exported; `base_branch` rejected as an additional property).

- [ ] **Step 3: Implement**

In `packages/contracts/src/schemas.ts`, change the `workspace` property of `runRequestSchema` to:

```ts
    workspace: {
      type: "object", additionalProperties: false,
      required: ["branch", "artifact_dir"],
      properties: {
        working_dir: nonEmptyString, branch: nonEmptyString, artifact_dir: nonEmptyString,
        /** Branch the workspace starts from and the pull request targets. Absent on requests written before #16. */
        base_branch: nonEmptyString,
      },
    },
```

Add after `runEventSchema`:

```ts
export const repositoryConfigSchema = {
  $id: "https://aidd.dev/autopilot/repository-config-1.json",
  type: "object", additionalProperties: false,
  required: ["schema_version"],
  properties: {
    schema_version: { const: 1 },
    base_branch: nonEmptyString,
    limits: {
      type: "object", additionalProperties: false,
      properties: {
        max_usd: { type: "number", minimum: 0 },
        max_wall_clock_seconds: { type: "integer", minimum: 1 },
        max_attempts: { type: "integer", minimum: 1 },
      },
    },
  },
} as const;
```

and next to the other type exports:

```ts
export type RepositoryConfig = FromSchema<typeof repositoryConfigSchema>;
```

In `packages/contracts/src/validate.ts`, extend the imports with `RepositoryConfig` / `repositoryConfigSchema`, compile it, and export the validator. Unknown-key errors must name the key, so this validator formats `additionalProperty`:

```ts
const validateConfig = ajv.compile<RepositoryConfig>(repositoryConfigSchema);

export const validateRepositoryConfig = (value: unknown): ValidationResult<RepositoryConfig> => {
  if (validateConfig(value)) return { ok: true, value };
  return {
    ok: false,
    errors: (validateConfig.errors ?? []).map((error) => {
      const extra = typeof error.params.additionalProperty === "string" ? ` (${error.params.additionalProperty})` : "";
      return `${error.instancePath || "/"} ${error.message ?? "is invalid"}${extra}`;
    }),
  };
};
```

In `packages/contracts/src/index.ts`:

```ts
export type { RepositoryConfig, RunEvent, RunRequest, RunResult } from "./schemas.js";
export { repositoryConfigSchema, runEventSchema, runRequestSchema, runResultSchema } from "./schemas.js";
export { validateRepositoryConfig, validateRunEvent, validateRunRequest, validateRunResult, type ValidationResult } from "./validate.js";
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run --workspace vitest.workspace.ts packages/contracts && npm run typecheck`
Expected: PASS, typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/contracts
git commit -m "feat(contracts): add repository config schema and request base branch" -m "Refs #16" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Resolve a repository config against host limits

**Files:**
- Create: `packages/core/src/repository-config.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/repository-config.test.ts`

**Interfaces:**
- Consumes: `validateRepositoryConfig`, `RunRequest` from `@aidd-autopilot/contracts`.
- Produces (exported from `@aidd-autopilot/core`):

```ts
export type RepositoryConfigFile =
  | { kind: "absent" }
  | { kind: "present"; blob_sha: string; text: string }
  | { kind: "invalid"; blob_sha: string | null; reason: string };
export interface RepositoryConfigSnapshot { default_branch: string; file: RepositoryConfigFile }
export interface RepositoryConfigSource { read(repository: string): Promise<RepositoryConfigSnapshot> }
export type ResolvedRepositoryConfig = { ok: true; base_branch: string; limits: RunRequest["limits"]; blob_sha: string | null };
export type RepositoryConfigResolution = ResolvedRepositoryConfig | { ok: false; errors: string[]; blob_sha: string | null };
export interface RepositoryConfigLoader { load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>> }
export const REPOSITORY_CONFIG_PATH = ".aidd/autopilot.json";
export function isValidBranchName(name: string): boolean;
export function resolveRepositoryConfig(input: { hostLimits: RunRequest["limits"]; snapshot: RepositoryConfigSnapshot }): RepositoryConfigResolution;
export class RepositoryConfigTable implements RepositoryConfigLoader {
  constructor(source: RepositoryConfigSource, repositories: readonly string[], hostLimits: RunRequest["limits"]);
  load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>>;
  get(repository: string): RepositoryConfigResolution; // throws if load() has not covered it
}
```

- [ ] **Step 1: Write the failing tests** — create `packages/core/test/repository-config.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  isValidBranchName,
  RepositoryConfigTable,
  resolveRepositoryConfig,
  type RepositoryConfigSnapshot,
} from "../src/index.js";

const hostLimits = { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 2 };
const present = (value: unknown, blob = "blob-1"): RepositoryConfigSnapshot => ({
  default_branch: "trunk",
  file: { kind: "present", blob_sha: blob, text: JSON.stringify(value) },
});

describe("resolveRepositoryConfig", () => {
  it("uses the default branch and host limits when the file is absent", () => {
    expect(resolveRepositoryConfig({ hostLimits, snapshot: { default_branch: "trunk", file: { kind: "absent" } } }))
      .toEqual({ ok: true, base_branch: "trunk", limits: hostLimits, blob_sha: null });
  });

  it("applies a declared base branch and limits equal to the host limits", () => {
    expect(resolveRepositoryConfig({ hostLimits, snapshot: present({ schema_version: 1, base_branch: "develop", limits: { ...hostLimits } }) }))
      .toEqual({ ok: true, base_branch: "develop", limits: hostLimits, blob_sha: "blob-1" });
  });

  it("keeps host values for limits the file omits", () => {
    expect(resolveRepositoryConfig({ hostLimits, snapshot: present({ schema_version: 1, limits: { max_usd: 3 } }) }))
      .toMatchObject({ ok: true, base_branch: "trunk", limits: { max_usd: 3, max_wall_clock_seconds: 7200, max_attempts: 2 } });
  });

  it("rejects a limit just above the host limit and names the key", () => {
    expect(resolveRepositoryConfig({ hostLimits, snapshot: present({ schema_version: 1, limits: { max_usd: 10.01, max_attempts: 3 } }) }))
      .toEqual({
        ok: false,
        errors: ["/limits/max_usd 10.01 exceeds the host limit 10", "/limits/max_attempts 3 exceeds the host limit 2"],
        blob_sha: "blob-1",
      });
  });

  it("rejects invalid JSON, schema violations, and invalid files", () => {
    expect(resolveRepositoryConfig({ hostLimits, snapshot: { default_branch: "trunk", file: { kind: "present", blob_sha: "b", text: "{" } } }))
      .toMatchObject({ ok: false, blob_sha: "b", errors: [expect.stringContaining("not valid JSON")] });
    expect(resolveRepositoryConfig({ hostLimits, snapshot: present({ schema_version: 1, extra: true }) }))
      .toMatchObject({ ok: false, errors: ["/ must NOT have additional properties (extra)"] });
    expect(resolveRepositoryConfig({ hostLimits, snapshot: { default_branch: "trunk", file: { kind: "invalid", blob_sha: null, reason: "too large" } } }))
      .toEqual({ ok: false, errors: ["too large"], blob_sha: null });
  });

  it.each(["..", "a..b", "-x", "a b", "x.lock", "a/.hidden", "a//b", "a/", "x~1", "x^", "a:b", "@", "a@{b"])(
    "rejects the branch name %j",
    (name) => {
      expect(isValidBranchName(name)).toBe(false);
      expect(resolveRepositoryConfig({ hostLimits, snapshot: present({ schema_version: 1, base_branch: name }) }))
        .toMatchObject({ ok: false, errors: [`/base_branch is not a valid branch name: ${JSON.stringify(name)}`] });
    },
  );

  it.each(["main", "develop", "release/2026-11", "feature/a.b_c-d"])("accepts the branch name %j", (name) => {
    expect(isValidBranchName(name)).toBe(true);
  });
});

describe("RepositoryConfigTable", () => {
  it("loads every repository once and serves the loaded resolution", async () => {
    const reads: string[] = [];
    const table = new RepositoryConfigTable({
      read: async (repository) => {
        reads.push(repository);
        return { default_branch: "main", file: { kind: "absent" } };
      },
    }, ["o/a", "o/b"], hostLimits);

    expect(() => table.get("o/a")).toThrow("Repository configuration was not loaded for o/a");
    const loaded = await table.load();

    expect(reads).toEqual(["o/a", "o/b"]);
    expect(loaded.get("o/b")).toEqual({ ok: true, base_branch: "main", limits: hostLimits, blob_sha: null });
    expect(table.get("o/a")).toEqual(loaded.get("o/a"));
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run --workspace vitest.workspace.ts packages/core/test/repository-config.test.ts`
Expected: FAIL (exports do not exist).

- [ ] **Step 3: Implement** — create `packages/core/src/repository-config.ts`:

```ts
import { validateRepositoryConfig, type RunRequest } from "@aidd-autopilot/contracts";

export const REPOSITORY_CONFIG_PATH = ".aidd/autopilot.json";

export type RepositoryConfigFile =
  | { kind: "absent" }
  | { kind: "present"; blob_sha: string; text: string }
  /** The path exists but cannot be a config: wrong type, too large, or not UTF-8. */
  | { kind: "invalid"; blob_sha: string | null; reason: string };

/** What a repository's default branch says, read without a ref so a pull request cannot change it. */
export interface RepositoryConfigSnapshot {
  default_branch: string;
  file: RepositoryConfigFile;
}

export interface RepositoryConfigSource {
  read(repository: string): Promise<RepositoryConfigSnapshot>;
}

export type ResolvedRepositoryConfig = {
  ok: true;
  base_branch: string;
  limits: RunRequest["limits"];
  blob_sha: string | null;
};

export type RepositoryConfigResolution =
  | ResolvedRepositoryConfig
  | { ok: false; errors: string[]; blob_sha: string | null };

export interface RepositoryConfigLoader {
  load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>>;
}

const LIMIT_KEYS = ["max_usd", "max_wall_clock_seconds", "max_attempts"] as const;

/** The subset of `git check-ref-format --branch` rules that can be checked without git. */
export function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 255 || name === "@") return false;
  if (name.startsWith("-") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;
  // Control characters, space, and the characters git forbids in ref names.
  if (/[\u0000- \u007f~^:?*[\\]/.test(name)) return false;
  return name.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Applies a repository's declared settings on top of the host's. A repository may only narrow the host
 * limits: a larger value is an error, never clamped, so the declared and effective budgets cannot differ.
 */
export function resolveRepositoryConfig(input: {
  hostLimits: RunRequest["limits"];
  snapshot: RepositoryConfigSnapshot;
}): RepositoryConfigResolution {
  const { hostLimits, snapshot } = input;
  const file = snapshot.file;
  if (file.kind === "absent") {
    return { ok: true, base_branch: snapshot.default_branch, limits: { ...hostLimits }, blob_sha: null };
  }
  if (file.kind === "invalid") return { ok: false, errors: [file.reason], blob_sha: file.blob_sha };

  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text) as unknown;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, errors: [`${REPOSITORY_CONFIG_PATH} is not valid JSON: ${detail}`], blob_sha: file.blob_sha };
  }
  const validated = validateRepositoryConfig(parsed);
  if (!validated.ok) return { ok: false, errors: validated.errors, blob_sha: file.blob_sha };

  const declared = validated.value;
  const errors: string[] = [];
  if (declared.base_branch !== undefined && !isValidBranchName(declared.base_branch)) {
    errors.push(`/base_branch is not a valid branch name: ${JSON.stringify(declared.base_branch)}`);
  }
  const limits = { ...hostLimits };
  for (const key of LIMIT_KEYS) {
    const value = declared.limits?.[key];
    if (value === undefined) continue;
    if (value > hostLimits[key]) errors.push(`/limits/${key} ${value} exceeds the host limit ${hostLimits[key]}`);
    else limits[key] = value;
  }
  if (errors.length > 0) return { ok: false, errors, blob_sha: file.blob_sha };
  return { ok: true, base_branch: declared.base_branch ?? snapshot.default_branch, limits, blob_sha: file.blob_sha };
}

/**
 * Reads every repository's config once per tick. The dispatch gate checks rulesets against the loaded
 * base branches, and the controller dispatches with the same values, so the two never disagree.
 */
export class RepositoryConfigTable implements RepositoryConfigLoader {
  private loaded: ReadonlyMap<string, RepositoryConfigResolution> | undefined;

  constructor(
    private readonly source: RepositoryConfigSource,
    private readonly repositories: readonly string[],
    private readonly hostLimits: RunRequest["limits"],
  ) {}

  async load(): Promise<ReadonlyMap<string, RepositoryConfigResolution>> {
    const entries: Array<[string, RepositoryConfigResolution]> = [];
    for (const repository of this.repositories) {
      const snapshot = await this.source.read(repository);
      entries.push([repository, resolveRepositoryConfig({ hostLimits: this.hostLimits, snapshot })]);
    }
    this.loaded = new Map(entries);
    return this.loaded;
  }

  get(repository: string): RepositoryConfigResolution {
    const resolution = this.loaded?.get(repository);
    if (resolution === undefined) throw new Error(`Repository configuration was not loaded for ${repository}`);
    return resolution;
  }
}
```

Append to `packages/core/src/index.ts`:

```ts
export {
  isValidBranchName,
  REPOSITORY_CONFIG_PATH,
  RepositoryConfigTable,
  resolveRepositoryConfig,
  type RepositoryConfigFile,
  type RepositoryConfigLoader,
  type RepositoryConfigResolution,
  type RepositoryConfigSnapshot,
  type RepositoryConfigSource,
  type ResolvedRepositoryConfig,
} from "./repository-config.js";
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run --workspace vitest.workspace.ts packages/core && npm run typecheck`
Expected: PASS, typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/repository-config.ts packages/core/src/index.ts packages/core/test/repository-config.test.ts
git commit -m "feat(core): resolve repository config against host limits" -m "Refs #16" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Read `.aidd/autopilot.json` from the default branch on GitHub

**Files:**
- Create: `packages/adapter-github/src/repository.ts` (move `parseRepository` and `isRecord` here)
- Create: `packages/adapter-github/src/github-repository-config-source.ts`
- Modify: `packages/adapter-github/src/github-issue-source.ts` (import the moved helpers; re-export the new class)
- Test: `packages/adapter-github/test/github-repository-config-source.test.ts`

**Interfaces:**
- Consumes: `RepositoryConfigSource`, `RepositoryConfigSnapshot`, `RepositoryConfigFile`, `REPOSITORY_CONFIG_PATH` from `@aidd-autopilot/core`.
- Produces: `GitHubRepositoryConfigSource` (exported from `@aidd-autopilot/adapter-github`, whose entry point is `github-issue-source.ts`), constructor `{ transport?: GitHubTransport; token?: string }`, `read(repository): Promise<RepositoryConfigSnapshot>`; `REPOSITORY_CONFIG_MAX_BYTES = 65536`.

- [ ] **Step 1: Move the shared helpers** — create `packages/adapter-github/src/repository.ts` with the bodies of `parseRepository` and `isRecord` cut from `github-issue-source.ts` (lines 338-350), now exported:

```ts
export function parseRepository(repository: string): { owner: string; repo: string } {
  const components = repository.split("/");
  const owner = components[0];
  const repo = components[1];
  if (components.length !== 2 || owner === undefined || owner.length === 0 || repo === undefined || repo.length === 0) {
    throw new Error(`Invalid GitHub repository: ${repository}`);
  }
  return { owner, repo };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
```

In `github-issue-source.ts`, delete those two functions and add `import { isRecord, parseRepository } from "./repository.js";`. Run `npx vitest run --workspace vitest.workspace.ts packages/adapter-github && npm run typecheck` — expected PASS (pure move).

- [ ] **Step 2: Write the failing tests** — create `packages/adapter-github/test/github-repository-config-source.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { GitHubRepositoryConfigSource, type GitHubRequest, type GitHubTransport } from "../src/github-issue-source.js";

class ContentsTransport implements GitHubTransport {
  readonly requests: GitHubRequest[] = [];
  defaultBranch: unknown = "trunk";
  contents: unknown = undefined;
  contentsError: unknown = undefined;

  async request<T>(request: GitHubRequest): Promise<T> {
    this.requests.push(request);
    if (request.path === "/repos/{owner}/{repo}") return { default_branch: this.defaultBranch } as T;
    if (request.path === "/repos/{owner}/{repo}/contents/.aidd/autopilot.json") {
      if (this.contentsError !== undefined) throw this.contentsError;
      return this.contents as T;
    }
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
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run --workspace vitest.workspace.ts packages/adapter-github/test/github-repository-config-source.test.ts`
Expected: FAIL (`GitHubRepositoryConfigSource` is not exported).

- [ ] **Step 4: Implement** — create `packages/adapter-github/src/github-repository-config-source.ts`:

```ts
import {
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfigFile,
  type RepositoryConfigSnapshot,
  type RepositoryConfigSource,
} from "@aidd-autopilot/core";
import { OctokitGitHubTransport, type GitHubTransport } from "./github-client.js";
import { isRecord, parseRepository } from "./repository.js";

export const REPOSITORY_CONFIG_MAX_BYTES = 64 * 1024;

export interface GitHubRepositoryConfigSourceOptions {
  transport?: GitHubTransport;
  token?: string;
}

/** Reads `.aidd/autopilot.json` from the default branch. Never passes a ref, so a pull request cannot supply its own settings. */
export class GitHubRepositoryConfigSource implements RepositoryConfigSource {
  private readonly transport: GitHubTransport;

  constructor(options: GitHubRepositoryConfigSourceOptions) {
    if (options.transport !== undefined) {
      this.transport = options.transport;
    } else {
      if (options.token === undefined) throw new Error("GitHub token is required");
      this.transport = new OctokitGitHubTransport({ token: options.token });
    }
  }

  async read(repository: string): Promise<RepositoryConfigSnapshot> {
    const { owner, repo } = parseRepository(repository);
    const info = await this.transport.request<unknown>({ method: "GET", path: "/repos/{owner}/{repo}", parameters: { owner, repo } });
    if (!isRecord(info) || typeof info.default_branch !== "string" || info.default_branch.length === 0) {
      throw new Error(`GitHub returned no default branch for ${repository}`);
    }
    let contents: unknown;
    try {
      contents = await this.transport.request<unknown>({
        method: "GET",
        // The path is literal so its slashes are never URL-encoded as a template parameter.
        path: `/repos/{owner}/{repo}/contents/${REPOSITORY_CONFIG_PATH}`,
        parameters: { owner, repo },
      });
    } catch (error: unknown) {
      if (isRecord(error) && error.status === 404) return { default_branch: info.default_branch, file: { kind: "absent" } };
      throw new Error(`Cannot read ${REPOSITORY_CONFIG_PATH} from ${repository}`, { cause: error });
    }
    return { default_branch: info.default_branch, file: decodeContents(contents) };
  }
}

function decodeContents(contents: unknown): RepositoryConfigFile {
  if (Array.isArray(contents)) {
    return { kind: "invalid", blob_sha: null, reason: `${REPOSITORY_CONFIG_PATH} is a directory, not a file` };
  }
  if (!isRecord(contents) || typeof contents.sha !== "string") {
    throw new Error(`GitHub returned an invalid contents response for ${REPOSITORY_CONFIG_PATH}`);
  }
  const blobSha = contents.sha;
  if (contents.type !== "file") {
    return { kind: "invalid", blob_sha: blobSha, reason: `${REPOSITORY_CONFIG_PATH} is a ${String(contents.type)}, not a regular file` };
  }
  const tooLarge: RepositoryConfigFile = {
    kind: "invalid", blob_sha: blobSha, reason: `${REPOSITORY_CONFIG_PATH} is larger than ${REPOSITORY_CONFIG_MAX_BYTES} bytes`,
  };
  if (typeof contents.size !== "number" || contents.size > REPOSITORY_CONFIG_MAX_BYTES) return tooLarge;
  if (contents.encoding !== "base64" || typeof contents.content !== "string") {
    throw new Error(`GitHub returned ${REPOSITORY_CONFIG_PATH} without base64 content`);
  }
  const bytes = Buffer.from(contents.content, "base64");
  if (bytes.length > REPOSITORY_CONFIG_MAX_BYTES) return tooLarge;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { kind: "invalid", blob_sha: blobSha, reason: `${REPOSITORY_CONFIG_PATH} starts with a byte order mark` };
  }
  try {
    return { kind: "present", blob_sha: blobSha, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { kind: "invalid", blob_sha: blobSha, reason: `${REPOSITORY_CONFIG_PATH} is not valid UTF-8` };
  }
}
```

In `github-issue-source.ts`, add next to the other exports at the top of the module (after the imports):

```ts
export { GitHubRepositoryConfigSource, REPOSITORY_CONFIG_MAX_BYTES } from "./github-repository-config-source.js";
```

- [ ] **Step 5: Run to verify pass**

Run: `npx vitest run --workspace vitest.workspace.ts packages/adapter-github && npm run typecheck`
Expected: PASS, typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add packages/adapter-github
git commit -m "feat(adapter-github): read .aidd/autopilot.json from the default branch" -m "Refs #16" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Controller pins the resolved config, blocks invalid configs, and publishes against the pinned base

**Files:**
- Modify: `packages/core/src/ports.ts` (`PullRequestInput.base`)
- Modify: `packages/core/src/run-record.ts` (`repository_config`)
- Modify: `packages/core/src/controller.ts` (dependency, `tick`, `start`, `retry`, `publishResult`)
- Modify: `packages/adapter-github/src/github-issue-source.ts` (use `input.base`, delete `GITHUB_PULL_REQUEST_BASE_BRANCH`)
- Modify: `apps/controller/src/main.ts:21`, `:548-551` (stop importing the deleted constant; the gate still checks `"main"` until Task 5)
- Test: `packages/core/test/controller.test.ts`, `packages/adapter-github/test/github-issue-source.test.ts`, `apps/controller/test/main.test.ts:246`

**Interfaces:**
- Consumes: `RepositoryConfigResolution`, `ResolvedRepositoryConfig` from Task 2.
- Produces: `ControllerDependencies.repositoryConfig?: (repository: string) => RepositoryConfigResolution`; `PullRequestInput.base: string`; `RunRecord.repository_config?: { blob_sha: string | null; base_branch: string }`.

- [ ] **Step 1: Write the failing controller tests** — add inside `describe("Controller", ...)` in `packages/core/test/controller.test.ts` (import `type RepositoryConfigResolution` from `../src/index.js`):

```ts
  const resolvedConfig = (): RepositoryConfigResolution => ({
    ok: true,
    base_branch: "develop",
    limits: { max_usd: 4, max_wall_clock_seconds: 600, max_attempts: 2 },
    blob_sha: "blob-1",
  });

  it("dispatches with the repository's resolved base branch and limits and publishes against that base", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string) => resolvedConfig(),
    };

    await new Controller(ports).tick();

    const limits = { max_usd: 4, max_wall_clock_seconds: 600, max_attempts: 2 };
    expect(ports.artifacts.requests[0]?.limits).toEqual(limits);
    expect(ports.artifacts.requests[0]?.workspace.base_branch).toBe("develop");
    expect(ports.store.records.get("run-1")).toMatchObject({
      task_limits: limits,
      repository_config: { blob_sha: "blob-1", base_branch: "develop" },
    });
    expect(ports.issue.pullRequests[0]?.base).toBe("develop");
  });

  it("blocks an Issue whose repository config is invalid without launching a runner", async () => {
    const ports = {
      ...makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } })),
      repositoryConfig: (_repository: string): RepositoryConfigResolution => ({
        ok: false,
        errors: ["/limits/max_usd 20 exceeds the host limit 10"],
        blob_sha: "blob-2",
      }),
    };

    await new Controller(ports).tick();

    expect(ports.issue.calls).toEqual(["markBlocked"]);
    expect(ports.issue.blocked).toEqual([{
      task,
      message: "Repository configuration .aidd/autopilot.json on the default branch is invalid: /limits/max_usd 20 exceeds the host limit 10. Fix it on the default branch, then requeue.",
      idempotencyKey: "repository-config:o/r:7:blob-2",
    }]);
    expect(ports.artifacts.requests).toHaveLength(0);
  });

  it("keeps the pinned base branch when a run is retried", async () => {
    const ports = { ...makePorts(retryableModelFailure("rate limited")), repositoryConfig: (_repository: string) => resolvedConfig() };
    const controller = new Controller(ports);
    await controller.tick();
    const waiting = ports.store.records.get("run-1")!;
    delete waiting.next_attempt_at;

    await controller.retry("run-1");

    expect(ports.artifacts.requests[1]?.workspace.base_branch).toBe("develop");
    expect(ports.artifacts.requests[1]?.limits.max_attempts).toBe(2);
  });

  it("publishes against main when the request has no base branch", async () => {
    const ports = makePorts(succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } }));

    await new Controller(ports).tick();

    expect(ports.artifacts.requests[0]?.workspace).not.toHaveProperty("base_branch");
    expect(ports.issue.pullRequests[0]?.base).toBe("main");
  });
```

Also update the existing expectation at `packages/core/test/controller.test.ts:742-747` to include `base: "main"`:

```ts
    expect(ports.issue.pullRequests).toEqual([{
      branch: "aidd/issue-7",
      base: "main",
      title: "x",
      body: "y",
      idempotency_key: "run-1",
    }]);
```

- [ ] **Step 2: Write the failing adapter test** — in `packages/adapter-github/test/github-issue-source.test.ts`, add `base: "main"` to the `pullRequestInput` constant (line 16) and add inside `describe("GitHubIssueSource", ...)`:

```ts
  it("opens the pull request against the requested base branch", async () => {
    const http = new FakeGitHubTransport();
    const adapter = new GitHubIssueSource({ repositories: ["acme/widgets"], transport: http });

    await adapter.publishPullRequest(task, { ...pullRequestInput, base: "develop" });

    expect(http.requests).toContainEqual(expect.objectContaining({
      method: "POST",
      path: "/repos/{owner}/{repo}/pulls",
      parameters: expect.objectContaining({ base: "develop", head: "aidd/issue-42" }),
    }));
  });
```

In `apps/controller/test/main.test.ts:246`, add `base: "main"` to the `publishPullRequest` argument.

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run --workspace vitest.workspace.ts packages/core packages/adapter-github`
Expected: FAIL (no `base` on published PR input, no `repository_config`, no block).

- [ ] **Step 4: Implement**

`packages/core/src/ports.ts` — `PullRequestInput`:

```ts
export interface PullRequestInput {
  branch: string;
  /** Branch the pull request targets. */
  base: string;
  title: string;
  body: string;
  idempotency_key: string;
}
```

`packages/core/src/run-record.ts` — add to `RunRecord` after `model_data_policy`:

```ts
  /** The repository config this run was dispatched with. `blob_sha` is null when the repository has no config file. */
  repository_config?: { blob_sha: string | null; base_branch: string };
```

`packages/core/src/controller.ts`:

1. Imports: add `import type { RepositoryConfigResolution, ResolvedRepositoryConfig } from "./repository-config.js";` and `REPOSITORY_CONFIG_PATH` as a value import from the same module.
2. Constants, next to `SIZE_CONFLICT_MESSAGE`:

```ts
/** PR base for requests written before repository configs existed (#16). */
const LEGACY_PULL_REQUEST_BASE = "main";
```

3. `ControllerDependencies`, after `limits`:

```ts
  /**
   * The repository's resolved `.aidd/autopilot.json`, loaded once per tick by the dispatch gate. Production
   * always provides it. Without it, runs use `limits` and carry no base branch (the pre-#16 behavior).
   */
  repositoryConfig?: (repository: string) => RepositoryConfigResolution;
```

4. `tick()` — after the `policy === undefined` check and before `fetchContext`, insert:

```ts
    const repositoryConfig = this.dependencies.repositoryConfig?.(task.repository);
    if (repositoryConfig !== undefined && !repositoryConfig.ok) {
      await this.dependencies.issue.markBlocked(
        task,
        `Repository configuration ${REPOSITORY_CONFIG_PATH} on the default branch is invalid: ${repositoryConfig.errors.join("; ")}. Fix it on the default branch, then requeue.`,
        `repository-config:${task.repository}:${task.issue_number}:${repositoryConfig.blob_sha ?? "none"}`,
      );
      return;
    }
```

and change the final call to `await this.start(task, context, 0, true, policy, repositoryConfig);`.

5. `start(...)` — add the parameter `repositoryConfig: ResolvedRepositoryConfig | undefined` and build the request from it:

```ts
    const limits = repositoryConfig?.limits ?? this.dependencies.limits;
    const workspace = this.dependencies.workspace(task, runId);
    const request: RunRequest = {
      schema_version: 1,
      run_id: runId,
      task,
      issue_context: context,
      workflow: this.dependencies.workflow,
      limits,
      workspace: repositoryConfig === undefined ? workspace : { ...workspace, base_branch: repositoryConfig.base_branch },
    };
```

In the `starting` RunRecord, set `task_limits: limits,` and add after `model_data_policy: modelDataPolicy,`:

```ts
      ...(repositoryConfig === undefined
        ? {}
        : { repository_config: { blob_sha: repositoryConfig.blob_sha, base_branch: repositoryConfig.base_branch } }),
```

6. `retry(...)` — keep the pinned base branch when rebuilding the workspace (replace the `workspace:` line of `retryRequest`):

```ts
      workspace: {
        ...this.dependencies.workspace(record.request.task, executionId),
        ...(record.request.workspace.base_branch === undefined ? {} : { base_branch: record.request.workspace.base_branch }),
      },
```

7. `publishResult(...)` — pass the base:

```ts
        pullRequestUrl = await this.dependencies.issue.publishPullRequest(task, {
          branch,
          base: request.workspace.base_branch ?? LEGACY_PULL_REQUEST_BASE,
          title,
          body,
          idempotency_key: record.run_id,
        });
```

`packages/adapter-github/src/github-issue-source.ts` — delete `export const GITHUB_PULL_REQUEST_BASE_BRANCH = "main";` and in `publishPullRequest` use `base: input.base,`.

`apps/controller/src/main.ts` — remove `GITHUB_PULL_REQUEST_BASE_BRANCH` from the adapter import (line 21) and, until Task 5 replaces the gate, pass the literal `"main"` at line 550.

- [ ] **Step 5: Run to verify pass**

Run: `npm test && npm run typecheck && npm run test:e2e`
Expected: PASS, typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add packages/core packages/adapter-github apps/controller
git commit -m "feat(core): dispatch with the repository config and publish against its base" -m "Refs #16" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Wire the config into the controller app: workspace base, gate, composition

**Files:**
- Create: `fixtures/repository-configs.ts`
- Modify: `apps/controller/src/main.ts` (`PreparingRunnerLauncher.launch`, `GitWorkspaceManager.prepare`, `prepareBaseBundle`, `ControllerSystem`, `composeController`, `gatedTick`)
- Modify (add `repositoryConfigs` to every `ControllerSystem` test double): `apps/controller/test/main.test.ts`, `apps/controller/test/audit-data.test.ts`, `apps/controller/test/emergency-stop-cli.test.ts`, `apps/controller/test/image-pins.test.ts`, `apps/controller/test/prune.test.ts`, `tests/docker/ops-stop-two-process.test.ts`, `tests/docker/ops-stop.test.ts`, `tests/docker/ops-verify-images.test.ts`, `tests/docker/support/tick-child.ts`
- Test: `apps/controller/test/main.test.ts`

**Interfaces:**
- Consumes: `RepositoryConfigTable`, `RepositoryConfigLoader`, `RepositoryConfigResolution` (Task 2), `GitHubRepositoryConfigSource` (Task 3), `ControllerDependencies.repositoryConfig` (Task 4).
- Produces: `ControllerSystem.repositoryConfigs: RepositoryConfigLoader` (required); `prepareBaseBundle` input `baseBranch?: string | undefined`; `GitWorkspaceManager.prepare` input `baseBranch?: string | undefined`; `fixedRepositoryConfigs(repositories: readonly string[], baseBranch?: string): RepositoryConfigLoader`.

- [ ] **Step 1: Add the fixture** — create `fixtures/repository-configs.ts`:

```ts
import type { RepositoryConfigLoader, RepositoryConfigResolution } from "../packages/core/src/index.js";

/** A loader that resolves every listed repository to one base branch, for tests that compose a ControllerSystem. */
export function fixedRepositoryConfigs(repositories: readonly string[], baseBranch = "main"): RepositoryConfigLoader {
  const resolution: RepositoryConfigResolution = {
    ok: true,
    base_branch: baseBranch,
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    blob_sha: null,
  };
  return { load: async () => new Map(repositories.map((repository) => [repository, resolution])) };
}
```

- [ ] **Step 2: Write the failing tests** in `apps/controller/test/main.test.ts` (import `fixedRepositoryConfigs` from `../../../fixtures/repository-configs.js`):

Next to the existing "prepares a fixed base bundle of the default branch" test:

```ts
  it("prepares the base bundle from the requested base branch instead of the default branch", async () => {
    const remote = await mkdtemp(join(tmpdir(), "aidd-controller-remote-"));
    const repository = await mkdtemp(join(tmpdir(), "aidd-controller-source-"));
    const worktreeRoot = await mkdtemp(join(tmpdir(), "aidd-controller-worktrees-"));
    temporaryDirectories.push(remote, repository, worktreeRoot);
    await run("git", ["init", "-b", "main", remote]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "base"]);
    await run("git", ["-C", remote, "switch", "-c", "develop"]);
    await run("git", ["-C", remote, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "develop"]);
    const developSha = (await execText("git", ["-C", remote, "rev-parse", "HEAD"])).trim();
    await run("git", ["-C", remote, "switch", "main"]);
    await run("git", ["init", "-b", "main", repository]);
    const target = join(worktreeRoot, "run-1");

    const prepared = await prepareBaseBundle({ repositoryDirectory: repository, remote, repository: "owner/repo", target, baseBranch: "develop" });

    expect(prepared).toEqual({ directory: target, baseSha: developSha });
  });
```

Next to the existing gate tests (the ones that assert `protect:owner/repo:main`):

```ts
  it("checks the ruleset on each repository's resolved base branch and skips invalid configs", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-controller-gate-config-")));
    temporaryDirectories.push(directory);
    const base = controllerConfigAt(directory);
    const brokenWorkspace = join(directory, "source-broken");
    const config: ControllerConfig = {
      ...base,
      repositories: ["owner/repo", "owner/broken"],
      repositoryWorkspaces: { ...base.repositoryWorkspaces, "owner/broken": brokenWorkspace },
      repositoryModelDataPolicies: { ...base.repositoryModelDataPolicies, "owner/broken": modelDataPolicy() },
    };
    const stateDirectory = join(directory, "production", "runs");
    await mkdir(stateDirectory, { recursive: true });
    await initializeMappedRepository(base.repositoryWorkspaces["owner/repo"]!);
    await mkdir(brokenWorkspace, { recursive: true });
    await run("git", ["init", "-q", "-b", "main", brokenWorkspace]);
    await run("git", ["-C", brokenWorkspace, "remote", "add", "origin", "git@github.com:owner/broken.git"]);
    const calls: string[] = [];

    const exitCode = await runCli(["tick"], {
      load: async () => config, verifyImages: imagesPinned,
      compose: () => ({
        controller: {
          reconcile: async () => undefined,
          retry: async () => undefined,
          tick: async () => { calls.push("tick"); },
        } as never,
        pullRequestPolicy: {
          assertPullRequestRequired: async (repository: string, branch: string) => { calls.push(`protect:${repository}:${branch}`); },
        },
        repositoryConfigs: {
          load: async () => new Map<string, RepositoryConfigResolution>([
            ["owner/repo", { ok: true, base_branch: "develop", limits: { max_usd: 1, max_wall_clock_seconds: 60, max_attempts: 1 }, blob_sha: "b1" }],
            ["owner/broken", { ok: false, errors: ["bad"], blob_sha: "b2" }],
          ]),
        },
        stateDirectory,
      }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual(["protect:owner/repo:develop", "tick"]);
  });
```

Add `type RepositoryConfigResolution` to the existing `@aidd-autopilot/core` import (line 7).

Also assert that production composition wires the table: right after `expect(() => composeController(config)).not.toThrow();` (line 355) add:

```ts
    expect(composeController(config).repositoryConfigs).toBeDefined();
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run --workspace vitest.workspace.ts apps/controller/test/main.test.ts`
Expected: FAIL (`baseBranch` ignored; gate still checks `main`; `repositoryConfigs` unused).

- [ ] **Step 4: Implement in `apps/controller/src/main.ts`**

Imports: add `GitHubRepositoryConfigSource` to the adapter import; add `RepositoryConfigTable` and `type RepositoryConfigLoader` to the `@aidd-autopilot/core` import.

`PreparingRunnerLauncher.launch` — pass the pinned base:

```ts
    await this.workspaceManager.prepare({
      repository: request.task.repository,
      runId: request.run_id,
      branch: request.workspace.branch,
      baseBranch: request.workspace.base_branch,
    });
```

`GitWorkspaceManager.prepare` — signature `prepare(input: { repository: string; runId: string; branch: string; baseBranch?: string | undefined })` and forward `baseBranch: input.baseBranch` to `prepareBaseBundle`. Update its doc comment: "Fetches the run's base branch (the repository's default branch for requests written before #16) ...".

`prepareBaseBundle` — add `baseBranch?: string | undefined;` to the input type and replace the first two lines of the `try` block:

```ts
    const baseBranch = input.baseBranch ?? await defaultBranchOf(source, remote);
    await executeFile("git", ["-C", source, "fetch", "--quiet", "--no-tags", remote, `refs/heads/${baseBranch}`]);
```

Change the thrown message below to `"Base branch did not resolve to a commit"` and the doc comment to "Fetches a remote's base branch (its default branch when none is given) ...".

`ControllerSystem` — add:

```ts
  /** Loaded once per tick by the dispatch gate; the controller dispatches with the same resolutions. */
  repositoryConfigs: RepositoryConfigLoader;
```

`composeController` — before `new Controller({`:

```ts
  const repositoryConfigs = new RepositoryConfigTable(
    new GitHubRepositoryConfigSource({ token: config.controllerGithubToken }),
    config.repositories,
    config.limits,
  );
```

add `repositoryConfig: (repository) => repositoryConfigs.get(repository),` to the `Controller` dependencies, and return `repositoryConfigs` in the system object.

`gatedTick` — replace the ruleset block (lines 548-551):

```ts
  const repositoryConfigs = await system.repositoryConfigs.load();
  await Promise.all(config.repositories.map(async (repository) => {
    const resolution = repositoryConfigs.get(repository);
    if (resolution === undefined) throw new Error(`Dispatch refused: no repository configuration was loaded for ${repository}`);
    // An invalid config blocks that repository's Issues at dispatch; its ruleset is not checked here.
    if (!resolution.ok) return;
    await system.pullRequestPolicy.assertPullRequestRequired(repository, resolution.base_branch);
  }));
```

- [ ] **Step 5: Update every `ControllerSystem` test double**

Find them with `grep -rn "pullRequestPolicy" apps/controller/test tests --include='*.ts'`. In each object that has `pullRequestPolicy`, add one property, using the repositories of that test's config:

```ts
        repositoryConfigs: fixedRepositoryConfigs(config.repositories),
```

If no `config` variable is in scope at that point, pass the literal list that the test's config uses (for `controllerConfigAt`, `["owner/repo"]`). Import `fixedRepositoryConfigs` with the correct relative path to `fixtures/repository-configs.ts` (`../../../fixtures/...` from `apps/controller/test`, `../../fixtures/...` from `tests/docker`, `../../../fixtures/...` from `tests/docker/support`).

- [ ] **Step 6: Run to verify pass**

Run: `npm test && npm run typecheck && npm run test:e2e`
Expected: PASS, typecheck exits 0. The existing assertions `protect:owner/repo:main` keep passing because the fixture resolves to `main`.

- [ ] **Step 7: Commit**

```bash
git add apps/controller fixtures tests/docker
git commit -m "feat(controller): load repository configs per tick and use their base branch" -m "Refs #16" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Document the file and the coupled image update; final verification

**Files:**
- Modify: `README.md` (new section after `## 設定項目 (config.json)`'s table, before `## Egress 制限`)
- Modify: `CLAUDE.md` (one line under "Runtime invariants")

- [ ] **Step 1: Add the README section** — insert before `## Egress 制限`:

```markdown
## リポジトリ設定 (.aidd/autopilot.json)

対象リポジトリの **default branch** に `.aidd/autopilot.json` を置くと、そのリポジトリの作業の起点・PR の base と、
タスクの予算を宣言できる。controller は tick ごとに GitHub の Contents API で default branch の版だけを読む
(作業ブランチや PR の中で書き換えても、その run には効かない)。ファイルが無いリポジトリは、default branch と
config.json の値で動く。

| キー | 必須 | 説明 |
|------|------|------|
| schema_version | ○ | `1` |
| base_branch | | 作業の起点と PR の base。省略時は default branch。production の ruleset 検査もこの branch を対象にする |
| limits.max_usd | | タスクの予算 (USD)。config.json の `max_usd_per_task` 以下 |
| limits.max_wall_clock_seconds | | タスクの実行時間上限。config.json の `max_wall_clock_seconds` 以下 |
| limits.max_attempts | | runner の総試行回数。config.json の `max_attempts` 以下 |

- 未知のキー、config.json の値を超える limits、不正な branch 名、64 KiB を超えるファイル、通常のファイル以外は
  不正とし、そのリポジトリの Issue を理由つきで `aidd:blocked` にする。default branch で直してから `aidd:run` を付け直す
- 使った設定の blob sha と base branch は RunRecord の `repository_config` に残る。retry は読み直さない
- この機能から run request に `workspace.base_branch` が加わった。runner も request を検証するため、
  **controller を更新するときは `scripts/build-image.sh` で runner image を作り直し、config.json の digest も更新する**
```

- [ ] **Step 2: Add the CLAUDE.md invariant** — under "## Runtime invariants", after the bullet that starts with "Workspaces are isolated per run.":

```markdown
- A repository's `.aidd/autopilot.json` is read only from its default branch, once per tick, and its resolved base
  branch and limits are pinned into the request and RunRecord. A repository may narrow the host limits, never widen them.
```

- [ ] **Step 3: Full verification**

Run each separately (do not chain with the commit):
- `npm run typecheck` — expected exit 0
- `npm test` — expected all pass
- `npm run test:e2e` — expected all pass
- `npx --yes shellcheck --version >/dev/null 2>&1 && shellcheck scripts/*.sh scripts/lib/*.sh || echo "shellcheck unavailable locally; CI runs it"` — no shell files change in this plan
- Optional, on a machine with the images built: `scripts/build-image.sh` then `bin/aidd-autopilot controller dry-run` against a repository with and without `.aidd/autopilot.json`. Record the outcome in the PR body.

- [ ] **Step 4: Commit**

```bash
git add README.md CLAUDE.md
git commit -m "docs: describe .aidd/autopilot.json and the coupled runner image update" -m "Refs #16" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
