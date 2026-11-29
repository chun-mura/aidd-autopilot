import { createHash } from "node:crypto";

/** The run artifact that records the egress proxy denials of every stage. */
export const EGRESS_DENIAL_ARTIFACT = "egress-denials.json";

/** Distinct destinations listed in the artifact. Denials beyond this are still counted in denied_count. */
export const MAX_DENIAL_DESTINATIONS = 50;

const UNRECOGNIZED = "(unrecognized)";

/** `<epoch seconds>.<millis> <result>/<http status> <CONNECT authority>`, as image/proxy writes it. */
const LOG_LINE = /^(\d{1,12})\.(\d{3}) ([A-Z_]+)\/(\d{3}) (\S+)$/;
const HOST_PORT = /^([a-z0-9.-]{1,253}):(\d{1,5})$/;

export interface EgressDenial {
  stage: string;
  /** host:port from the CONNECT request, or "(unrecognized)" for any other authority. */
  destination: string;
  count: number;
  first_seen: string;
  last_seen: string;
}

/**
 * Reads one stage's proxy access log and keeps the denied CONNECT requests, grouped by destination.
 * Only the authority of each line is used, so a path, query or header cannot reach the record.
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
 * The artifact bytes and the total denial count. The count covers every denial, and the listed
 * destinations are capped at MAX_DENIAL_DESTINATIONS in the order they were first seen.
 */
export function renderEgressDenials(denials: readonly EgressDenial[]): { bytes: Buffer; count: number } {
  const count = denials.reduce((total, denial) => total + denial.count, 0);
  const value = {
    schema_version: 1,
    denied_count: count,
    truncated: denials.length > MAX_DENIAL_DESTINATIONS,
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
