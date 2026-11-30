import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AutomationState, FireRecord } from "@aidd-autopilot/core";
import { FileAutomationStateStore, FileFireStore } from "../src/automation-store.js";
import { ContainerAutomationPreflight } from "../src/automation-preflight.js";
import { resumeController, writeEmergencyStop } from "../src/emergency-stop.js";
import { pruneTerminalRuns } from "../src/prune.js";
import { renderStatusReport } from "../src/status-report.js";

const temporaryRoot = fileURLToPath(new URL("../../../node_modules/.cache/aidd-controller-tests/", import.meta.url));
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function directory(): Promise<string> {
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const path = await mkdtemp(join(temporaryRoot, "aidd-automation-"));
  directories.push(path);
  return path;
}

const state = (extra: Partial<AutomationState> = {}): AutomationState => ({ schema_version: 1, repository: "owner/repo", automation_id: "weekly", fires: [], discarded: [], ...extra });
const fire = (fireId: string, extra: Partial<FireRecord> = {}): FireRecord => ({
  fire_id: fireId, repository: "owner/repo", automation_id: "weekly", state: "issue_created",
  created_at: "2026-10-01T00:00:00.000Z", state_changed_at: "2026-10-01T00:00:00.000Z",
  trigger_key: `schedule:${fireId}`, trigger: { kind: "schedule", automation_id: "weekly", slot: "2026-10-01T00:00:00.000Z" },
  base_branch: "main", issue: { title: "t", body: "b" }, issue_number: 5, ...extra,
});

describe("automation stores", () => {
  it("writes state owner-only and atomically, and keeps a change made by another writer", async () => {
    const root = await directory();
    const store = new FileAutomationStateStore(join(root, "automations"));

    await store.update("owner/repo", "weekly", () => state({ last_slot: "2026-11-30T01:00:00.000Z" }));
    await store.update("owner/repo", "weekly", (current) => ({ ...current!, fires: ["2026-11-30T01:00:00.000Z"] }));

    expect(await store.load("owner/repo", "weekly")).toMatchObject({ last_slot: "2026-11-30T01:00:00.000Z", fires: ["2026-11-30T01:00:00.000Z"] });
    const path = join(root, "automations", "owner__repo__weekly.json");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, "automations"))).mode & 0o777).toBe(0o700);
    expect((await readdir(join(root, "automations"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await store.remove("owner/repo", "weekly");
    expect(await store.list()).toEqual([]);
  });

  it("refuses names that could leave its directory", async () => {
    const root = await directory();
    await expect(new FileAutomationStateStore(root).load("owner/repo/../x", "weekly")).rejects.toThrow("Invalid repository");
    await expect(new FileAutomationStateStore(root).load("owner\\x/repo", "weekly")).rejects.toThrow("Invalid repository");
    await expect(new FileAutomationStateStore(root).load("owner/repo", "../x")).rejects.toThrow("Invalid automation id");
    await expect(new FileFireStore(root).load("../fire")).rejects.toThrow("Invalid fire id");
  });

  it("lists only readable fire records whose file name matches", async () => {
    const root = await directory();
    const store = new FileFireStore(root);
    await store.save(fire("fire-1"));
    await writeFile(join(root, "fire-2.json"), "{not json");
    await writeFile(join(root, "fire-3.json"), JSON.stringify(fire("fire-4")));
    expect((await store.list()).map((record) => record.fire_id)).toEqual(["fire-1"]);
    expect((await stat(join(root, "fire-1.json"))).mode & 0o777).toBe(0o600);
  });
});

describe("ContainerAutomationPreflight", () => {
  it("keeps a sanitized 1 KiB tail of stderr and removes the fixed copy on cleanup", async () => {
    const root = await directory();
    const workspace = join(root, "workspaces", "fire-1");
    await mkdir(workspace, { recursive: true });
    const cleaned: string[] = [];
    const preflight = new ContainerAutomationPreflight({
      runner: {
        run: async () => ({ exitCode: 2, timedOut: false, stderrTail: `\u001b[31m${"x".repeat(2000)}</function_calls>end\n` }),
        cleanup: async (fireId: string) => { cleaned.push(fireId); },
      },
      prepareBase: async () => undefined,
      workspacePath: () => workspace,
      artifactRoot: join(root, "artifacts"),
    });

    const outcome = await preflight.run({ fire_id: "fire-1", repository: "owner/repo", commands: ["false"], timeout_seconds: 5 });

    expect(outcome.exit_code).toBe(2);
    expect(Buffer.byteLength(outcome.output_tail)).toBeLessThanOrEqual(1024);
    expect(outcome.output_tail).not.toContain("\u001b");
    expect(outcome.output_tail).toContain("&lt;/function_calls>end");
    await preflight.cleanup("fire-1");
    expect(cleaned).toEqual(["fire-1"]);
    await expect(stat(workspace)).rejects.toThrow();
  });
});

describe("prune and resume over fires", () => {
  it("prunes terminal fires older than the cutoff with their artifacts, and never an unfinished one", async () => {
    const root = await directory();
    const fires = new FileFireStore(join(root, "production", "automation-fires"));
    await fires.save(fire("fire-old"));
    await fires.save(fire("fire-recent", { state_changed_at: "2026-11-29T00:00:00.000Z" }));
    await fires.save(fire("fire-live", { state: "preflight" }));
    await mkdir(join(root, "production", "artifacts", "fire-old"), { recursive: true });

    const dry = await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 7, now: new Date("2026-11-30T00:00:00Z"), dryRun: true });
    expect(dry.fires).toEqual({ deleted: 1, kept_unfinished: 1, candidates: ["fire-old"] });
    expect(await fires.load("fire-old")).toBeDefined();

    await pruneTerminalRuns({ dataDirectory: root, olderThanDays: 7, now: new Date("2026-11-30T00:00:00Z"), dryRun: false });
    expect((await fires.list()).map((record) => record.fire_id).sort()).toEqual(["fire-live", "fire-recent"]);
    await expect(stat(join(root, "production", "artifacts", "fire-old"))).rejects.toThrow();
  });

  it("refuses resume while a fire is unfinished", async () => {
    const root = await directory();
    await writeEmergencyStop(root, "drill", new Date("2026-11-30T00:00:00Z"));
    await expect(resumeController({ dataDirectory: root, records: [], unfinishedFires: ["fire-1"], countLabeledResources: async () => 0 }))
      .rejects.toThrow("fire-1");
    await expect(readFile(join(root, "emergency-stop.json"), "utf8")).resolves.toContain("drill");
  });
});

describe("status", () => {
  it("shows each automation's last fire, its latest discard, and the fires in progress", () => {
    const text = renderStatusReport({
      records: [],
      now: new Date("2026-11-30T12:00:00Z"),
      gate: undefined,
      automations: {
        states: [state({
          last_fire: { at: "2026-11-30T11:00:00.000Z", fire_id: "fire-1", trigger_key: "schedule:x" },
          discarded: [{ at: "2026-11-30T11:30:00.000Z", reason: "rate_limited" }],
        })],
        fires: [fire("fire-1", { issue_number: 41 }), fire("fire-2", { state: "preflight" })],
      },
      budgets: [{ scope: "automation", period: "daily", period_key: "2026-11-30", cap_usd: 5, spent_usd: 1, reserved_usd: 0, remaining_usd: 4 }],
    });
    expect(text).toContain("予算 automation daily 2026-11-30");
    expect(text).toContain("automation owner/repo:weekly: 最後の起動 2026-11-30T11:00:00.000Z (issue_created #41) / 捨てた起動 1 件 (最新 rate_limited 2026-11-30T11:30:00.000Z)");
    expect(text).toContain("automation fire fire-2 (owner/repo:weekly): preflight");
  });
});
