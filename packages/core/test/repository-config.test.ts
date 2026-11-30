import { describe, expect, it } from "vitest";
import {
  HOST_VERIFY_TIMEOUT_SECONDS,
  isValidBranchName,
  RepositoryConfigTable,
  resolveRepositoryConfig,
  type RepositoryConfigSnapshot,
} from "../src/index.js";

const hostLimits = { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 2 };
const hostMaxConcurrentRuns = 3;
const present = (value: unknown, blob = "blob-1"): RepositoryConfigSnapshot => ({
  default_branch: "trunk",
  file: { kind: "present", blob_sha: blob, text: JSON.stringify(value) },
});

describe("resolveRepositoryConfig", () => {
  it("uses the default branch and host limits when the file is absent", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: { default_branch: "trunk", file: { kind: "absent" } } }))
      .toEqual({ ok: true, base_branch: "trunk", limits: hostLimits, blob_sha: null });
  });

  it("applies a declared base branch and limits equal to the host limits", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, base_branch: "develop", limits: { ...hostLimits } }) }))
      .toEqual({ ok: true, base_branch: "develop", limits: hostLimits, blob_sha: "blob-1" });
  });

  it("keeps host values for limits the file omits", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_usd: 3 } }) }))
      .toMatchObject({ ok: true, base_branch: "trunk", limits: { max_usd: 3, max_wall_clock_seconds: 7200, max_attempts: 2 } });
  });

  it("rejects a limit just above the host limit and names the key", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_usd: 10.01, max_attempts: 3 } }) }))
      .toEqual({
        ok: false,
        errors: ["/limits/max_usd 10.01 exceeds the host limit 10", "/limits/max_attempts 3 exceeds the host limit 2"],
        blob_sha: "blob-1",
      });
  });

  it("pins per-size budgets that do not exceed the effective max_usd", () => {
    expect(resolveRepositoryConfig({
      hostLimits,
      hostMaxConcurrentRuns,
      snapshot: present({ schema_version: 1, limits: { max_usd: 6, max_usd_by_size: { S: 2, M: 4, L: 6 } } }),
    })).toMatchObject({ ok: true, limits: { max_usd: 6, max_usd_by_size: { S: 2, M: 4, L: 6 } } });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_usd_by_size: { M: 10 } } }) }))
      .toMatchObject({ ok: true, limits: { max_usd: 10, max_usd_by_size: { M: 10 } } });
  });

  it("rejects a per-size budget above the effective max_usd instead of clamping it", () => {
    expect(resolveRepositoryConfig({
      hostLimits,
      hostMaxConcurrentRuns,
      snapshot: present({ schema_version: 1, limits: { max_usd: 3, max_usd_by_size: { S: 2, L: 6 } } }),
    })).toEqual({ ok: false, errors: ["/limits/max_usd_by_size/L 6 exceeds max_usd 3"], blob_sha: "blob-1" });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_usd_by_size: { M: 10.5 } } }) }))
      .toMatchObject({ ok: false, errors: ["/limits/max_usd_by_size/M 10.5 exceeds max_usd 10"] });
  });

  it("rejects unknown sizes and negative per-size budgets", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_usd_by_size: { XL: 1 } } }) }))
      .toMatchObject({ ok: false });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_usd_by_size: { S: -1 } } }) }))
      .toMatchObject({ ok: false });
  });

  it("applies a repository bound on concurrent runs up to the host bound, and rejects a wider one", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_concurrent_runs: 3 } }) }))
      .toEqual({ ok: true, base_branch: "trunk", limits: hostLimits, max_concurrent_runs: 3, blob_sha: "blob-1" });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_concurrent_runs: 1 } }) }))
      .toMatchObject({ ok: true, max_concurrent_runs: 1 });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_concurrent_runs: 4 } }) }))
      .toEqual({ ok: false, errors: ["/limits/max_concurrent_runs 4 exceeds the host limit 3"], blob_sha: "blob-1" });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, limits: { max_concurrent_runs: 0 } }) }))
      .toMatchObject({ ok: false });
  });

  it("rejects invalid JSON, schema violations, and invalid files", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: { default_branch: "trunk", file: { kind: "present", blob_sha: "b", text: "{" } } }))
      .toMatchObject({ ok: false, blob_sha: "b", errors: [expect.stringContaining("not valid JSON")] });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, extra: true }) }))
      .toMatchObject({ ok: false, errors: ["/ must NOT have additional properties (extra)"] });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: { default_branch: "trunk", file: { kind: "invalid", blob_sha: null, reason: "too large" } } }))
      .toEqual({ ok: false, errors: ["too large"], blob_sha: null });
  });

  it("caps the number of errors and reports how many were dropped", () => {
    const extras = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`extra_${index}`, true]));
    const resolution = resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, ...extras }) });

    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.errors).toHaveLength(11);
    expect(resolution.errors[10]).toBe("… and 4990 more errors");
    expect(resolution.errors.join("\n").length).toBeLessThan(3000);
  });

  it("truncates repository-supplied error text to 200 characters", () => {
    const longKey = "k".repeat(1000);
    const unknownKey = resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, [longKey]: true }) });
    const longBranch = resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, base_branch: "b".repeat(1000) }) });

    for (const resolution of [unknownKey, longBranch]) {
      expect(resolution.ok).toBe(false);
      if (resolution.ok) continue;
      expect(resolution.errors.length).toBeGreaterThan(0);
      for (const error of resolution.errors) {
        expect(error.length).toBeLessThanOrEqual(200);
        expect(error.endsWith("…")).toBe(true);
      }
    }
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, base_branch: "x..y" }) }))
      .toMatchObject({ errors: ['/base_branch is not a valid branch name: "x..y"'] });
  });

  it.each(["..", "a..b", "-x", "a b", "x.lock", "a/.hidden", "a//b", "a/", "x~1", "x^", "a:b", "@", "a@{b"])(
    "rejects the branch name %j",
    (name) => {
      expect(isValidBranchName(name)).toBe(false);
      expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, base_branch: name }) }))
        .toMatchObject({ ok: false, errors: [`/base_branch is not a valid branch name: ${JSON.stringify(name)}`] });
    },
  );

  it.each(["main", "develop", "release/2026-11", "feature/a.b_c-d"])("accepts the branch name %j", (name) => {
    expect(isValidBranchName(name)).toBe(true);
  });
});

describe("resolveRepositoryConfig budgets", () => {
  const hostBudgets = { daily_usd: 20, monthly_usd: 200, per_repository: { "o/a": { daily_usd: 8 } } };
  const resolve = (value: unknown, repository = "o/a") =>
    resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, hostBudgets, repository, snapshot: present(value) });

  it("uses the host's repository caps when the file declares none", () => {
    expect(resolve({ schema_version: 1 })).toMatchObject({ ok: true, budgets: { daily_usd: 8 } });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, hostBudgets, repository: "o/a", snapshot: { default_branch: "trunk", file: { kind: "absent" } } }))
      .toMatchObject({ ok: true, budgets: { daily_usd: 8 } });
    expect(resolve({ schema_version: 1 }, "o/b")).not.toHaveProperty("budgets");
  });

  it("applies caps that narrow the host's repository and global caps, up to equal", () => {
    expect(resolve({ schema_version: 1, budgets: { daily_usd: 8, monthly_usd: 50 } }))
      .toMatchObject({ ok: true, budgets: { daily_usd: 8, monthly_usd: 50 } });
    expect(resolve({ schema_version: 1, budgets: { daily_usd: 2 } })).toMatchObject({ ok: true, budgets: { daily_usd: 2 } });
  });

  it("rejects a cap wider than the host's instead of clamping it", () => {
    expect(resolve({ schema_version: 1, budgets: { daily_usd: 8.5, monthly_usd: 201 } })).toEqual({
      ok: false,
      errors: ["/budgets/daily_usd 8.5 exceeds the host cap 8", "/budgets/monthly_usd 201 exceeds the host cap 200"],
      blob_sha: "blob-1",
    });
    // Without a repository cap, the global cap bounds it.
    expect(resolve({ schema_version: 1, budgets: { daily_usd: 21 } }, "o/b"))
      .toMatchObject({ ok: false, errors: ["/budgets/daily_usd 21 exceeds the host cap 20"] });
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
    }, ["o/a", "o/b"], hostLimits, hostMaxConcurrentRuns);

    expect(() => table.get("o/a")).toThrow("Repository configuration was not loaded for o/a");
    const loaded = await table.load();

    expect(reads).toEqual(["o/a", "o/b"]);
    expect(loaded.get("o/b")).toEqual({ ok: true, base_branch: "main", limits: hostLimits, blob_sha: null });
    expect(table.get("o/a")).toEqual(loaded.get("o/a"));
  });
});

describe("resolveRepositoryConfig setup", () => {
  it("leaves setup out of the resolution when the file declares none", () => {
    const resolution = resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1 }) });
    expect(resolution).toEqual({ ok: true, base_branch: "trunk", limits: hostLimits, blob_sha: "blob-1" });
    expect(resolution).not.toHaveProperty("setup");
  });

  it("pins the declared commands with the safe defaults filled in", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, setup: { commands: ["pip install -r requirements.txt"] } }) }))
      .toEqual({
        ok: true,
        base_branch: "trunk",
        limits: hostLimits,
        blob_sha: "blob-1",
        setup: { commands: ["pip install -r requirements.txt"], allow_install_scripts: false, timeout_seconds: 900 },
      });
  });

  it("keeps the declared install-script choice and a shorter timeout", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, setup: { allow_install_scripts: true, timeout_seconds: 120 } }) }))
      .toMatchObject({ ok: true, setup: { commands: [], allow_install_scripts: true, timeout_seconds: 120 } });
  });

  it("refuses a timeout above the host deps timeout and names the key, without clamping", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, setup: { timeout_seconds: 901 } }) }))
      .toEqual({ ok: false, errors: ["/setup/timeout_seconds 901 exceeds the host limit 900"], blob_sha: "blob-1" });
  });

  it("accepts a timeout equal to the host deps timeout", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, setup: { timeout_seconds: 900 } }) }))
      .toMatchObject({ ok: true, setup: { timeout_seconds: 900 } });
  });
});

describe("resolveRepositoryConfig follow_up", () => {
  const hostFollowUp = { review: true, ci: true, max_runs_per_pull_request: 3, max_usd_per_pull_request: 10, max_consecutive_failures: 2, poll_interval_seconds: 300 };

  it("leaves follow_up out when the repository declares none, so the host policy applies", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, hostFollowUp, snapshot: present({ schema_version: 1 }) }))
      .not.toHaveProperty("follow_up");
  });

  it("narrows the host policy with the declared values", () => {
    expect(resolveRepositoryConfig({
      hostLimits, hostMaxConcurrentRuns, hostFollowUp,
      snapshot: present({ schema_version: 1, follow_up: { review: false, max_runs_per_pull_request: 1, max_usd_per_pull_request: 4 } }),
    })).toMatchObject({
      ok: true,
      follow_up: { review: false, max_runs_per_pull_request: 1, max_usd_per_pull_request: 4, max_consecutive_failures: 2, poll_interval_seconds: 300 },
    });
  });

  it("rejects a value larger than the host's instead of clamping it", () => {
    const resolution = resolveRepositoryConfig({
      hostLimits, hostMaxConcurrentRuns, hostFollowUp,
      snapshot: present({ schema_version: 1, follow_up: { max_runs_per_pull_request: 4, max_usd_per_pull_request: 10.5, max_consecutive_failures: 3 } }),
    });
    expect(resolution).toMatchObject({ ok: false });
    expect(resolution.ok ? [] : resolution.errors).toEqual([
      "/follow_up/max_runs_per_pull_request 4 exceeds the host limit 3",
      "/follow_up/max_usd_per_pull_request 10.5 exceeds the host limit 10",
      "/follow_up/max_consecutive_failures 3 exceeds the host limit 2",
    ]);
  });

  it("defaults the host policy from the task budget when none is given", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, follow_up: { max_usd_per_pull_request: 10 } }) }))
      .toMatchObject({ ok: true, follow_up: { max_runs_per_pull_request: 3, max_usd_per_pull_request: 10, max_consecutive_failures: 2 } });
  });
});

describe("resolveRepositoryConfig review_risk", () => {
  const resolve = (config: Record<string, unknown>) =>
    resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, ...config }) });

  it("leaves the policy out when the file declares none, which the controller treats as shadow with no paths", () => {
    expect(resolve({})).not.toHaveProperty("reviewRisk");
  });

  it("defaults the mode to shadow and the paths to none", () => {
    expect(resolve({ review_risk: {} })).toMatchObject({ ok: true, reviewRisk: { mode: "shadow", high_risk_paths: [] } });
  });

  it("pins the declared mode and paths", () => {
    expect(resolve({ review_risk: { mode: "label", high_risk_paths: ["src/auth/**", "**/migrations/**"] } }))
      .toMatchObject({ ok: true, reviewRisk: { mode: "label", high_risk_paths: ["src/auth/**", "**/migrations/**"] } });
  });

  it.each([
    ["an unknown mode", { mode: "approve" }],
    ["an unknown key", { auto_merge: true }],
    ["a path with a control character", { high_risk_paths: ["src/\nauth"] }],
    ["a path with a backtick", { high_risk_paths: ["src/`auth`"] }],
    ["an oversized path", { high_risk_paths: ["a".repeat(201)] }],
    ["too many paths", { high_risk_paths: Array.from({ length: 51 }, (_, index) => `dir${index}/**`) }],
  ])("refuses %s", (_name, reviewRisk) => {
    expect(resolve({ review_risk: reviewRisk })).toMatchObject({ ok: false });
  });
});

describe("resolveRepositoryConfig verify", () => {
  it("leaves verify out of the resolution when the file declares none", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1 }) })).not.toHaveProperty("verify");
  });

  it("pins the declared commands in order with the host per-command timeout", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, verify: { commands: ["npm run lint", "npm test"] } }) }))
      .toEqual({
        ok: true,
        base_branch: "trunk",
        limits: hostLimits,
        blob_sha: "blob-1",
        verify: { commands: ["npm run lint", "npm test"], timeout_seconds: HOST_VERIFY_TIMEOUT_SECONDS },
      });
  });

  it("keeps a shorter or equal timeout and refuses a longer one without clamping", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, verify: { commands: ["npm test"], timeout_seconds: 60 } }) }))
      .toMatchObject({ ok: true, verify: { timeout_seconds: 60 } });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, verify: { commands: ["npm test"], timeout_seconds: HOST_VERIFY_TIMEOUT_SECONDS } }) }))
      .toMatchObject({ ok: true, verify: { timeout_seconds: HOST_VERIFY_TIMEOUT_SECONDS } });
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, verify: { commands: ["npm test"], timeout_seconds: HOST_VERIFY_TIMEOUT_SECONDS + 1 } }) }))
      .toEqual({
        ok: false,
        errors: [`/verify/timeout_seconds ${HOST_VERIFY_TIMEOUT_SECONDS + 1} exceeds the host limit ${HOST_VERIFY_TIMEOUT_SECONDS}`],
        blob_sha: "blob-1",
      });
  });
});

describe("resolveRepositoryConfig knowledge", () => {
  it("leaves knowledge out when the repository declares none", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1 }) }))
      .not.toHaveProperty("knowledge");
  });

  it("fills the defaults: disabled, CLAUDE.md and AGENTS.md, 40 lines, 4096 bytes, 0.5 USD, one open pull request", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, knowledge: {} }) }))
      .toMatchObject({
        ok: true,
        knowledge: { enabled: false, paths: ["CLAUDE.md", "AGENTS.md"], max_added_lines: 40, max_bytes: 4096, max_usd: 0.5, max_open_pull_requests: 1 },
      });
  });

  it("lowers the default phase budget to 20% of a small host budget", () => {
    expect(resolveRepositoryConfig({ hostLimits: { ...hostLimits, max_usd: 1 }, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, knowledge: {} }) }))
      .toMatchObject({ ok: true, knowledge: { max_usd: 0.2 } });
  });

  it("rejects a phase budget above 20% of the host budget", () => {
    expect(resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, knowledge: { max_usd: 2.01 } }) }))
      .toMatchObject({ ok: false, errors: ["/knowledge/max_usd 2.01 exceeds 20% of the host max_usd 10"] });
  });

  it.each([".claude/**", ".github/workflows/x.md", ".aidd/autopilot.json", "docs/../CLAUDE.md", "/CLAUDE.md", "src/**"])(
    "rejects the knowledge path %s as a configuration error",
    (pattern) => {
      const resolution = resolveRepositoryConfig({ hostLimits, hostMaxConcurrentRuns, snapshot: present({ schema_version: 1, knowledge: { paths: ["CLAUDE.md", pattern] } }) });
      expect(resolution).toMatchObject({ ok: false });
      expect(resolution.ok ? "" : resolution.errors[0]).toContain("/knowledge/paths/1");
    },
  );

  it("keeps declared values", () => {
    expect(resolveRepositoryConfig({
      hostLimits,
      hostMaxConcurrentRuns,
      snapshot: present({ schema_version: 1, knowledge: { enabled: true, paths: ["docs/agents/**"], max_added_lines: 10, max_bytes: 100, max_usd: 1, max_open_pull_requests: 2 } }),
    })).toMatchObject({
      ok: true,
      knowledge: { enabled: true, paths: ["docs/agents/**"], max_added_lines: 10, max_bytes: 100, max_usd: 1, max_open_pull_requests: 2 },
    });
  });
});
