import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BLOCK_REASONS, Controller, FileRunStore, type IssueContext, type IssueSource, type NotificationEvent, type TaskRef } from "@aidd-autopilot/core";
import { FakeRunnerLauncher, succeededResult } from "../../../fixtures/workflows/fake-runner.js";
import { HoldingNotifier } from "../src/holding-notifier.js";
import { pruneNotifications, readWebhookUrl, WebhookNotifier, webhookPayload } from "../src/webhook-notifier.js";

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolveClose) => {
    server.close(resolveClose);
    server.closeAllConnections();
  })));
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function dataDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidd-webhook-")));
  temporaryDirectories.push(directory);
  return directory;
}

interface MockWebhook {
  url: string;
  bodies: unknown[];
}

/** A local webhook. `respond` decides each request's status; it may also never answer. */
async function mockWebhook(respond: (index: number, request: IncomingMessage, response: ServerResponse) => void = (_index, _request, response) => response.end("ok")): Promise<MockWebhook> {
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      respond(bodies.length - 1, request, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  // The path stands in for a webhook secret: it must never be written anywhere.
  return { url: `http://127.0.0.1:${port}/services/T000/B000/sentinel-webhook-secret`, bodies };
}

async function urlFile(directory: string, url: string, mode = 0o600): Promise<string> {
  const path = join(directory, "webhook-url");
  await writeFile(path, `${url}\n`, { mode });
  await chmod(path, mode);
  return path;
}

const blocked: NotificationEvent = {
  type: "blocked",
  id: "run-1:blocked",
  occurred_at: "2026-11-30T00:00:00.000Z",
  repository: "o/r",
  issue_number: 7,
  run_id: "run-1",
  reason_code: "retry_exhausted",
  reason: BLOCK_REASONS.retry_exhausted,
};

const everyEvent: NotificationEvent[] = [
  { type: "needs_info", id: "run-1:needs_info", occurred_at: "2026-11-30T00:00:00.000Z", repository: "o/r", issue_number: 7, run_id: "run-1" },
  blocked,
  { type: "pull_request_created", id: "run-2:pull_request_created", occurred_at: "2026-11-30T00:00:00.000Z", repository: "o/r", issue_number: 8, run_id: "run-2", pull_request_url: "https://github.com/o/r/pull/9" },
  { type: "split_proposed", id: "run-3:split_proposed", occurred_at: "2026-11-30T00:00:00.000Z", repository: "o/r", issue_number: 10, run_id: "run-3", pull_request_url: "https://github.com/o/r/pull/11" },
  { type: "emergency_stop", id: "emergency_stop:stop-1", occurred_at: "2026-11-30T00:00:00.000Z" },
  { type: "emergency_resume", id: "emergency_resume:stop-1", occurred_at: "2026-11-30T00:00:00.000Z" },
  { type: "budget_cap_reached", id: "budget_cap_reached:global:monthly:2026-11", occurred_at: "2026-11-30T00:00:00.000Z", period: "monthly", period_key: "2026-11", cap_usd: 300, spent_usd: 290.5, reserved_usd: 9.75 },
  { type: "automation_discarded", id: "automation_discarded:o/r:weekly:schedule:x", occurred_at: "2026-11-30T00:00:00.000Z", repository: "o/r", automation_id: "weekly", reason: "rate_limited" },
];

async function filesUnder(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
  return texts.join("\n");
}

describe("WebhookNotifier", () => {
  it("posts every event type as Slack-compatible JSON with the structured event", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook();
    const notifier = new WebhookNotifier({ urlFile: await urlFile(directory, webhook.url), dataDirectory: directory });

    for (const event of everyEvent) await notifier.notify(event);

    expect(webhook.bodies.map((body) => (body as { event: { type: string } }).event.type)).toEqual(everyEvent.map((event) => event.type));
    expect(webhook.bodies[1]).toEqual({
      text: "[aidd-autopilot] o/r#7 blocked (retry_exhausted): Runner retry limit exhausted. https://github.com/o/r/issues/7",
      event: { ...blocked, issue_url: "https://github.com/o/r/issues/7" },
    });
    for (const body of webhook.bodies) expect(typeof (body as { text: unknown }).text).toBe("string");
    expect((webhook.bodies.at(-1) as { text: string }).text).toBe("[aidd-autopilot] automation o/r:weekly did not open its Issue (rate_limited). See controller status.");
  });

  it("sends only the configured event types", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook();
    const notifier = new WebhookNotifier({ urlFile: await urlFile(directory, webhook.url), dataDirectory: directory, events: ["blocked"] });

    for (const event of everyEvent) await notifier.notify(event);

    expect(webhook.bodies.map((body) => (body as { event: { type: string } }).event.type)).toEqual(["blocked"]);
  });

  it("does not send an id twice, across notifier instances", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook();
    const options = { urlFile: await urlFile(directory, webhook.url), dataDirectory: directory };

    await new WebhookNotifier(options).notify(blocked);
    await new WebhookNotifier(options).notify(blocked);

    expect(webhook.bodies).toHaveLength(1);
  });

  it("retries once, records the failure by code, and never throws or writes the URL", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook((_index, _request, response) => {
      response.statusCode = 500;
      response.end("sentinel-webhook-secret echoed");
    });
    const notifier = new WebhookNotifier({ urlFile: await urlFile(directory, webhook.url), dataDirectory: directory, now: () => new Date("2026-11-30T01:00:00.000Z") });

    await expect(notifier.notify(blocked)).resolves.toBeUndefined();

    expect(webhook.bodies).toHaveLength(2);
    const log = await readFile(join(directory, "notifications", "failures.jsonl"), "utf8");
    expect(log.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { at: "2026-11-30T01:00:00.000Z", event_id: "run-1:blocked", event_type: "blocked", error: "http_500" },
    ]);
    const notifications = await filesUnder(join(directory, "notifications"));
    expect(notifications).not.toContain("sentinel-webhook-secret");
    expect(notifications).not.toContain("127.0.0.1");
  });

  it("sends a failed id again on the next attempt, then only once", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook((index, _request, response) => {
      response.statusCode = index < 2 ? 503 : 200;
      response.end();
    });
    const notifier = new WebhookNotifier({ urlFile: await urlFile(directory, webhook.url), dataDirectory: directory });

    await notifier.notify(blocked);
    await notifier.notify(blocked);
    await notifier.notify(blocked);

    expect(webhook.bodies).toHaveLength(3);
  });

  it("gives up after the timeout on each attempt", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook(() => undefined);
    const notifier = new WebhookNotifier({ urlFile: await urlFile(directory, webhook.url), dataDirectory: directory, timeoutMs: 50 });

    await notifier.notify(blocked);

    const log = await readFile(join(directory, "notifications", "failures.jsonl"), "utf8");
    expect(JSON.parse(log.trim())).toMatchObject({ error: "timeout" });
  });

  it("records an unreadable URL file without sending", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook();
    const notifier = new WebhookNotifier({ urlFile: await urlFile(directory, webhook.url, 0o644), dataDirectory: directory });

    await notifier.notify(blocked);

    expect(webhook.bodies).toEqual([]);
    const log = await readFile(join(directory, "notifications", "failures.jsonl"), "utf8");
    expect(JSON.parse(log.trim())).toMatchObject({ error: "url_file_invalid" });
  });
});

describe("WebhookNotifier with the controller", () => {
  const task: TaskRef = { provider: "github", repository: "o/r", issue_number: 7 };
  class Issues implements IssueSource {
    readonly calls: string[] = [];
    async listQueued(): Promise<TaskRef[]> { return [task]; }
    async listSizeConflicts(): Promise<TaskRef[]> { return []; }
    async listResumable(): Promise<TaskRef[]> { return []; }
    async questionRoundCount(): Promise<number> { return 0; }
    async fetchContext(): Promise<IssueContext> { return { title: "t", body: "b", comments: [] }; }
    async markQueued(): Promise<void> {}
    async markRunning(): Promise<void> {}
    async markNeedsInfo(): Promise<void> {}
    async markBlocked(): Promise<void> { this.calls.push("markBlocked"); }
    async publishPullRequest(): Promise<string> { this.calls.push("publishPullRequest"); return "https://github.com/o/r/pull/1"; }
    async markDone(): Promise<void> { this.calls.push("markDone"); }
    async markSplitProposed(): Promise<void> { this.calls.push("markSplitProposed"); }
  }

  it("finishes the run when the webhook fails, and keeps the URL out of every file under the data directory", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook((_index, _request, response) => {
      response.statusCode = 500;
      response.end();
    });
    const result = succeededResult({ branch: "aidd/issue-7", pr: { title: "x", body: "y" } });
    const issue = new Issues();
    const store = new FileRunStore(join(directory, "production", "runs"));
    const controller = new Controller({
      issue,
      runner: new FakeRunnerLauncher(result),
      store,
      artifacts: {
        writeRequest: async (request) => `/artifacts/${request.run_id}/request.json`,
        readResult: async () => result,
        writeResult: async () => undefined,
      },
      workflow: { id: "aidd", version: "1" },
      runnerImageDigest: "sha256:runner",
      adapterVersions: {},
      limits: { max_usd: 10, max_wall_clock_seconds: 7200, max_attempts: 1 },
      splitMessages: { pullRequest: () => ({ title: "t", body: "b" }), comment: () => "c" },
      workspace: () => ({ branch: "aidd/issue-7", artifact_dir: join(directory, "artifacts") }),
      modelDataPolicy: () => ({ classification: "internal-test", approved_by: "policy-owner", approved_on: "2026-11-01" }),
      // The URL file sits outside the data directory, so every file the controller wrote can be searched for the URL.
      notifier: new WebhookNotifier({ urlFile: await urlFile(await dataDirectory(), webhook.url), dataDirectory: directory }),
      createRunId: () => "run-1",
    });

    for (const runId of await controller.dispatch({ records: [], owned: new Set(), maxConcurrentRuns: 1 })) await controller.advance(runId);

    expect(webhook.bodies).toHaveLength(2);
    expect(issue.calls).toEqual(["publishPullRequest", "markDone"]);
    expect((await store.load("run-1"))?.state).toBe("succeeded");
    const written = await filesUnder(directory);
    expect(written).toContain("http_500");
    expect(written).not.toContain("sentinel-webhook-secret");
  });
});

describe("pruneNotifications", () => {
  it("removes sent ids and failure lines older than the cutoff, and keeps newer ones", async () => {
    const directory = await dataDirectory();
    const webhook = await mockWebhook();
    const options = { urlFile: await urlFile(directory, webhook.url), dataDirectory: directory };
    await new WebhookNotifier(options).notify(blocked);
    await new WebhookNotifier({ ...options, now: () => new Date("2026-11-30T00:00:00.000Z") }).notify({ ...blocked, id: "recent" });
    const sentDirectory = join(directory, "notifications", "sent");
    const [oldMarker] = await readdir(sentDirectory);
    const old = new Date("2026-01-01T00:00:00.000Z");
    await utimes(join(sentDirectory, oldMarker!), old, old);
    await writeFile(join(directory, "notifications", "failures.jsonl"), [
      JSON.stringify({ at: "2026-01-01T00:00:00.000Z", event_id: "a", event_type: "blocked", error: "timeout" }),
      JSON.stringify({ at: "2026-11-29T00:00:00.000Z", event_id: "b", event_type: "blocked", error: "timeout" }),
      "",
    ].join("\n"));
    const cutoffMs = Date.parse("2026-06-01T00:00:00.000Z");

    expect(await pruneNotifications({ dataDirectory: directory, cutoffMs, dryRun: true })).toEqual({ sent: 1, failures: 1 });
    expect(await readdir(sentDirectory)).toHaveLength(2);
    expect(await pruneNotifications({ dataDirectory: directory, cutoffMs, dryRun: false })).toEqual({ sent: 1, failures: 1 });

    expect(await readdir(sentDirectory)).toHaveLength(1);
    const log = await readFile(join(directory, "notifications", "failures.jsonl"), "utf8");
    expect(log.trim().split("\n").map((line) => (JSON.parse(line) as { event_id: string }).event_id)).toEqual(["b"]);
  });
});

describe("HoldingNotifier", () => {
  it("holds events until release, then sends them in parallel within the budget", async () => {
    const delivered: string[] = [];
    const hanging = { notify: async (event: NotificationEvent) => { delivered.push(event.id); await new Promise(() => undefined); } };
    const notifier = new HoldingNotifier(hanging, 50);

    notifier.hold();
    await notifier.notify(blocked);
    await notifier.notify({ ...blocked, id: "second" });
    expect(delivered).toEqual([]);

    const startedAt = Date.now();
    await notifier.release([{ type: "emergency_stop", id: "stop", occurred_at: "2026-11-30T00:00:00.000Z" }]);

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(delivered).toEqual(["run-1:blocked", "second", "stop"]);
  });
});

describe("readWebhookUrl", () => {
  it("accepts an owner-only file with an https URL", async () => {
    const directory = await dataDirectory();
    const url = await readWebhookUrl(await urlFile(directory, "https://hooks.example.test/services/x", 0o400));
    expect(url.hostname).toBe("hooks.example.test");
  });

  it("refuses a group- or world-readable file without quoting it", async () => {
    const directory = await dataDirectory();
    await expect(readWebhookUrl(await urlFile(directory, "https://hooks.example.test/secret-path", 0o640))).rejects.toThrow(/^notifications\.webhook_url_file must be owner-only/);
  });

  it("refuses a symbolic link", async () => {
    const directory = await dataDirectory();
    const target = await urlFile(directory, "https://hooks.example.test/x");
    const link = join(directory, "link");
    await symlink(target, link);
    await expect(readWebhookUrl(link)).rejects.toThrow();
  });

  it("refuses plain http to a non-loopback host, without quoting the URL", async () => {
    const directory = await dataDirectory();
    const failure = readWebhookUrl(await urlFile(directory, "http://hooks.example.test/secret-path"));
    await expect(failure).rejects.toThrow("must hold an https URL");
    await expect(failure).rejects.not.toThrow("secret-path");
  });
});

describe("webhookPayload", () => {
  it("escapes Slack control characters in controller text", () => {
    const payload = webhookPayload({
      type: "budget_cap_reached", id: "b", occurred_at: "2026-11-30T00:00:00.000Z",
      period: "daily", period_key: "2026-11-30", repository: "o/<!channel>&", cap_usd: 8, spent_usd: 7.6, reserved_usd: 0,
    });
    expect(payload.text).toBe("[aidd-autopilot] budget cap reached (daily 2026-11-30, o/&lt;!channel&gt;&amp;): spent $7.60 + reserved $0.00 of $8.00");
  });
});
