import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Controller,
  FileRunStore,
  type ControllerDependencies,
  type RunRecord,
} from "../src/index.js";

// State corruption (AC-PROC-003). A RunRecord that is truncated or otherwise unreadable must fail
// closed: reconcile does not collect the run, does not touch the Issue or the pull request, and does
// not publish. The controller cannot write a block without a readable record, because the Issue it
// would block is named only in that record. So the outcome is "fail closed, no publish, reconcile
// keeps failing until an operator acts", and that is what these tests pin down.

const RUN_ID = "run-state-1";

function recordFor(): RunRecord {
  const request = {
    schema_version: 1,
    run_id: RUN_ID,
    task: { provider: "github", repository: "owner/repo", issue_number: 1 },
    issue_context: { title: "Fictional", body: "Fictional", comments: [] },
    workflow: { id: "aidd", version: "1" },
    limits: { max_usd: 5, max_wall_clock_seconds: 300, max_attempts: 1 },
    workspace: { branch: "aidd/owner-repo-1-run-state-1", artifact_dir: "/tmp/none", working_dir: "/tmp/none" },
  };
  return {
    run_id: RUN_ID,
    state: "running",
    state_changed_at: "2026-11-28T00:00:00.000Z",
    attempt: 0,
    workflow: { id: "aidd", version: "1" },
    runner_image_digest: "sha256:0",
    adapter_versions: {},
    request,
    execution_ids: [RUN_ID],
    started_at: "2026-11-28T00:00:00.000Z",
    task_limits: request.limits,
    consumed_usd: 0,
    runner_cleanup_completed: false,
    model_data_policy: { classification: "internal", approver: "fictional", approved_at: "2026-11-01T00:00:00.000Z" },
  } as unknown as RunRecord;
}

describe("controller state corruption (AC-PROC-003)", () => {
  const scratch: string[] = [];

  afterEach(async () => {
    await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("does not collect, touch the Issue, or publish when the RunRecord is truncated, and reports the read error", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-state-"));
    scratch.push(directory);
    const store = new FileRunStore(directory);
    await store.save(recordFor());
    const recordPath = join(directory, `${RUN_ID}.json`);
    const before = await readFile(recordPath, "utf8");
    expect(before.length).toBeGreaterThan(20);
    await truncate(recordPath, Math.floor(before.length / 2));

    const calls: string[] = [];
    const port = (name: string) => new Proxy({}, {
      get(_target, property) {
        calls.push(`${name}.${String(property)}`);
        throw new Error(`${name} must not be reached when the record is unreadable`);
      },
    });
    const controller = new Controller({
      issue: port("issue") as ControllerDependencies["issue"],
      runner: port("runner") as ControllerDependencies["runner"],
      artifacts: port("artifacts") as ControllerDependencies["artifacts"],
      store,
      workflow: { id: "aidd", version: "1" },
      runnerImageDigest: "sha256:0",
      adapterVersions: {},
      limits: recordFor().request!.limits,
      workspace: () => recordFor().request!.workspace,
      modelDataPolicy: () => undefined,
      splitMessages: port("splitMessages") as ControllerDependencies["splitMessages"],
    });

    await expect(controller.reconcile(RUN_ID)).rejects.toThrow(SyntaxError);
    expect(calls).toEqual([]);
  });

  it("keeps a corrupted record on disk unchanged, so the failure stays visible to the operator", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aidd-state-"));
    scratch.push(directory);
    const recordPath = join(directory, `${RUN_ID}.json`);
    await writeFile(recordPath, "{\"run_id\":\"run-state-1\",\"state\":\"runn");
    const store = new FileRunStore(directory);

    await expect(store.load(RUN_ID)).rejects.toThrow(SyntaxError);
    expect(await readFile(recordPath, "utf8")).toBe("{\"run_id\":\"run-state-1\",\"state\":\"runn");
  });
});
