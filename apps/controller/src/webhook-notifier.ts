import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { NotificationEvent, NotificationEventType, Notifier } from "@aidd-autopilot/core";

// The controller (host) sends notifications itself; no container is involved. The webhook host receives
// event metadata only (repository, Issue/PR numbers and URLs, state, reason code, a fixed reason), and that
// is still an external transfer. The URL is a secret: it is read from an owner-only file when an event is
// sent and never written to a log, record, artifact, or error.

const DEFAULT_TIMEOUT_MS = 5_000;
const ATTEMPTS = 2;
const MAX_URL_FILE_BYTES = 4 * 1024;
const NOTIFICATIONS_DIRECTORY = "notifications";
const FAILURE_LOG = "failures.jsonl";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface WebhookNotifierOptions {
  /** Absolute path of the owner-only file that holds the webhook URL. */
  urlFile: string;
  /** Event types to send. Undefined sends every type. */
  events?: readonly NotificationEventType[];
  /** Sent ids and failures are kept under `<dataDirectory>/notifications`. */
  dataDirectory: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** Fixed error codes. A failure is recorded by code only, so no URL or response text reaches the log. */
export type WebhookFailureCode = "url_file_invalid" | "timeout" | "network" | "internal" | `http_${number}`;

export interface WebhookFailureEntry {
  at: string;
  event_id: string;
  event_type: NotificationEventType;
  error: WebhookFailureCode;
}

/**
 * POSTs Slack-compatible JSON (`text` plus the structured `event`) to the configured webhook. Best effort: each
 * attempt has a short timeout, a failed attempt is retried once, and a final failure is appended to
 * `notifications/failures.jsonl` by code. `notify` never throws. An id that was sent is recorded in
 * `notifications/sent/`, so a transition repeated after a crash does not notify twice.
 */
export class WebhookNotifier implements Notifier {
  private readonly directory: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly events: ReadonlySet<NotificationEventType> | undefined;

  constructor(private readonly options: WebhookNotifierOptions) {
    this.directory = join(options.dataDirectory, NOTIFICATIONS_DIRECTORY);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.events = options.events === undefined ? undefined : new Set(options.events);
  }

  async notify(event: NotificationEvent): Promise<void> {
    try {
      if (this.events !== undefined && !this.events.has(event.type)) return;
      if (await this.wasSent(event.id)) return;
      const failure = await this.deliver(event);
      if (failure === undefined) await this.markSent(event);
      else await this.recordFailure(event, failure);
    } catch {
      // A notification never changes or stops the transition that caused it. The failure is still recorded.
      await this.recordFailure(event, "internal").catch(() => undefined);
    }
  }

  private async deliver(event: NotificationEvent): Promise<WebhookFailureCode | undefined> {
    let url: URL;
    try {
      url = await readWebhookUrl(this.options.urlFile);
    } catch {
      return "url_file_invalid";
    }
    const body = JSON.stringify(webhookPayload(event));
    let failure: WebhookFailureCode | undefined;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      try {
        const response = await this.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          // A redirect could send the payload somewhere the operator did not configure.
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        await response.body?.cancel().catch(() => undefined);
        if (response.ok) return undefined;
        failure = `http_${response.status}`;
      } catch (error: unknown) {
        failure = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network";
      }
    }
    return failure;
  }

  private sentPath(id: string): string {
    return join(this.directory, "sent", createHash("sha256").update(id).digest("hex"));
  }

  private async wasSent(id: string): Promise<boolean> {
    try {
      await stat(this.sentPath(id));
      return true;
    } catch {
      return false;
    }
  }

  private async markSent(event: NotificationEvent): Promise<void> {
    await mkdir(join(this.directory, "sent"), { recursive: true, mode: 0o700 });
    try {
      const file = await open(this.sentPath(event.id), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(`${JSON.stringify({ id: event.id, type: event.type, sent_at: this.now().toISOString() })}\n`);
      } finally {
        await file.close();
      }
    } catch (error: unknown) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
    }
  }

  private async recordFailure(event: NotificationEvent, code: WebhookFailureCode): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const entry: WebhookFailureEntry = { at: this.now().toISOString(), event_id: event.id, event_type: event.type, error: code };
    const file = await open(join(this.directory, FAILURE_LOG), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(`${JSON.stringify(entry)}\n`);
    } finally {
      await file.close();
    }
  }
}

/**
 * Retention for the notification records: removes sent-id markers written before the cutoff and drops failure
 * lines recorded before it. Returns what was (or, with dryRun, would be) removed. A transition older than the
 * prune cutoff is not repeated (unfinished runs are never pruned), so its sent id is no longer needed.
 * The failure log is rewritten through a temporary file and a rename; a failure appended meanwhile by a
 * worker can be lost, which only affects that diagnostic line.
 */
export async function pruneNotifications(input: { dataDirectory: string; cutoffMs: number; dryRun: boolean }): Promise<{ sent: number; failures: number }> {
  const directory = join(input.dataDirectory, NOTIFICATIONS_DIRECTORY);
  let sent = 0;
  const sentDirectory = join(directory, "sent");
  let names: string[] = [];
  try {
    names = await readdir(sentDirectory);
  } catch {
    // No sent directory yet: nothing to prune.
  }
  for (const name of names) {
    if (!/^[0-9a-f]{64}$/.test(name)) continue;
    const path = join(sentDirectory, name);
    const metadata = await lstat(path).catch(() => undefined);
    if (metadata === undefined || !metadata.isFile() || metadata.mtimeMs > input.cutoffMs) continue;
    sent += 1;
    if (!input.dryRun) await rm(path, { force: true });
  }
  const logPath = join(directory, FAILURE_LOG);
  let text: string;
  try {
    text = await readFile(logPath, "utf8");
  } catch {
    return { sent, failures: 0 };
  }
  const lines = text.split("\n").filter((line) => line.length > 0);
  const kept = lines.filter((line) => {
    try {
      const at = Date.parse((JSON.parse(line) as { at?: unknown }).at as string);
      return !Number.isNaN(at) && at > input.cutoffMs;
    } catch {
      return false;
    }
  });
  const failures = lines.length - kept.length;
  if (!input.dryRun && failures > 0) {
    const temporary = `${logPath}.${process.pid}.${Date.now()}.tmp`;
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(kept.map((line) => `${line}\n`).join(""));
    } finally {
      await file.close();
    }
    await rename(temporary, logPath);
  }
  return { sent, failures };
}

/**
 * Reads the webhook URL. The file must be a regular file, not a link, owned by the controller user and closed
 * to group and others (the same checks as the GitHub App key). The URL must be https; plain http is accepted
 * only for a loopback host. Errors never quote the file's contents.
 */
export async function readWebhookUrl(path: string): Promise<URL> {
  let text: string;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new Error("notifications.webhook_url_file must be a regular file");
    if ((metadata.mode & 0o077) !== 0) throw new Error("notifications.webhook_url_file must be owner-only (mode 0600 or 0400)");
    if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) {
      throw new Error("notifications.webhook_url_file must be owned by the controller user");
    }
    if (metadata.size > MAX_URL_FILE_BYTES) throw new Error("notifications.webhook_url_file is too large");
    text = (await file.readFile("utf8")).trim();
  } finally {
    await file.close();
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("notifications.webhook_url_file must hold one absolute URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error("notifications.webhook_url_file must hold an https URL");
  }
  return url;
}

/** The JSON body: Slack reads `text`; other receivers can use `event`. Both carry metadata only. */
export function webhookPayload(event: NotificationEvent): { text: string; event: NotificationEvent & { issue_url?: string } } {
  const issueUrl = "issue_number" in event ? `https://github.com/${event.repository}/issues/${event.issue_number}` : undefined;
  return {
    text: `[aidd-autopilot] ${summary(event, issueUrl)}`,
    event: { ...event, ...(issueUrl === undefined ? {} : { issue_url: issueUrl }) },
  };
}

function summary(event: NotificationEvent, issueUrl: string | undefined): string {
  const issue = "issue_number" in event ? `${escape(event.repository)}#${event.issue_number}` : "";
  switch (event.type) {
    case "needs_info":
      return `${issue} needs info: the run asked questions on the Issue. ${issueUrl}`;
    case "blocked":
      return `${issue} blocked (${event.reason_code}): ${escape(event.reason)}. ${issueUrl}`;
    case "pull_request_created":
      return `${issue} pull request created: ${event.pull_request_url} (Issue ${issueUrl})`;
    case "split_proposed":
      return `${issue} split proposed: the Issue is too large for one pull request.${event.pull_request_url === undefined ? "" : ` Design PR ${event.pull_request_url}`} (Issue ${issueUrl})`;
    case "emergency_stop":
      return event.marker_write_failed === true
        ? "emergency stop ran, but its marker could not be written: new runs may still be dispatched. Check the controller now."
        : "emergency stop is in force: no new run is dispatched. See controller status.";
    case "emergency_resume":
      return "emergency stop lifted: dispatch resumes.";
    case "budget_cap_reached":
      return `budget cap reached (${event.automation === true ? "automation " : ""}${event.period} ${escape(event.period_key)}${event.repository === undefined ? "" : `, ${escape(event.repository)}`}): `
        + `spent $${event.spent_usd.toFixed(2)} + reserved $${event.reserved_usd.toFixed(2)} of $${event.cap_usd.toFixed(2)}`;
    case "automation_discarded":
      return `automation ${escape(event.repository)}:${escape(event.automation_id)} did not open its Issue (${event.reason}). See controller status.`;
  }
}

/** Slack treats &, <, and > as control characters in text. */
function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
