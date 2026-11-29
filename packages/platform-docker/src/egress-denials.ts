import { createHash } from "node:crypto";

/** The run artifact that records the egress proxy denials of every stage. */
export const EGRESS_DENIAL_ARTIFACT = "egress-denials.json";

/** Distinct destinations listed in the artifact. Denials beyond this are still counted in denied_count. */
export const MAX_DENIAL_DESTINATIONS = 50;

/**
 * Output budget the parent keeps free for the denial file. Agent output is ingested against the limits
 * minus this reserve, so the file always fits. A rendered record stays below DENIAL_RESERVE_BYTES.
 */
export const DENIAL_RESERVE_BYTES = 64 * 1024;
export const DENIAL_RESERVE_FILES = 1;

const UNRECOGNIZED = "(unrecognized)";

/** `<epoch seconds>.<millis> <result>/<http status> <CONNECT authority>`, as image/proxy writes it. */
const LOG_LINE = /^(\d{1,12})\.(\d{3}) ([A-Z_]+)\/(\d{3}) (\S+)$/;
const HOST_PORT = /^([a-z0-9.-]{1,253}):(\d{1,5})$/;

/**
 * complete: the whole access log was read. truncated: the log was longer than the read cap, so only its
 * first part is counted. unavailable: the log could not be read, so nothing is known about the stage.
 */
export type LogStatus = "complete" | "truncated" | "unavailable";

export interface EgressDenial {
  stage: string;
  /** host:port from the CONNECT request, or "(unrecognized)" for any other authority. */
  destination: string;
  count: number;
  first_seen: string;
  last_seen: string;
}

export interface StageLog {
  stage: string;
  status: LogStatus;
  denials: EgressDenial[];
}

/**
 * Reads one stage's proxy access log. A non-zero exit with output is the read cap being hit (the output
 * is cut at the cap), so the complete lines before it are still counted and the stage is marked truncated.
 */
export function parseStageLog(stage: string, stdout: string, exitCode: number): StageLog {
  if (exitCode === 0) return { stage, status: "complete", denials: parseEgressDenials(stdout, stage) };
  if (stdout.length === 0) return unavailableStageLog(stage);
  const whole = stdout.endsWith("\n") ? stdout : stdout.slice(0, stdout.lastIndexOf("\n") + 1);
  return { stage, status: "truncated", denials: parseEgressDenials(whole, stage) };
}

export function unavailableStageLog(stage: string): StageLog {
  return { stage, status: "unavailable", denials: [] };
}

/**
 * Keeps the denied CONNECT requests of one log, grouped by destination. Only the authority of each line is
 * used, so a path, query or header cannot reach the record.
 */
export function parseEgressDenials(log: string, stage: string): EgressDenial[] {
  const byDestination = new Map<string, EgressDenial>();
  for (const raw of log.split("\n")) {
    const match = LOG_LINE.exec(raw.trim());
    if (match === null || match[3] !== "TCP_DENIED") continue;
    const [, seconds = "0", millis = "0", , , authority = ""] = match;
    const at = new Date(Number(seconds) * 1000 + Number(millis)).toISOString();
    const destination = destinationOf(authority);
    const existing = byDestination.get(destination);
    if (existing === undefined) {
      byDestination.set(destination, { stage, destination, count: 1, first_seen: at, last_seen: at });
    } else {
      existing.count += 1;
      existing.last_seen = at;
    }
  }
  return [...byDestination.values()];
}

/**
 * The artifact bytes and the total denial count across the stages. The count covers every denial, and the
 * listed destinations are capped at MAX_DENIAL_DESTINATIONS in stage order.
 */
export function renderEgressDenials(logs: readonly StageLog[]): { bytes: Buffer; count: number } {
  const denials = logs.flatMap((log) => log.denials);
  const count = denials.reduce((total, denial) => total + denial.count, 0);
  const value = {
    schema_version: 1,
    denied_count: count,
    destinations_truncated: denials.length > MAX_DENIAL_DESTINATIONS,
    logs: logs.map(({ stage, status }) => ({ stage, status })),
    destinations: denials.slice(0, MAX_DENIAL_DESTINATIONS),
  };
  return { bytes: Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"), count };
}

export function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function destinationOf(authority: string): string {
  const match = HOST_PORT.exec(authority.toLowerCase());
  if (match === null || Number(match[2]) > 65535) return UNRECOGNIZED;
  return `${match[1]}:${Number(match[2])}`;
}
