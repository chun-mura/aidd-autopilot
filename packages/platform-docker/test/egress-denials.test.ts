import { describe, expect, it } from "vitest";
import {
  DENIAL_RESERVE_BYTES,
  EGRESS_DENIAL_ARTIFACT,
  MAX_DENIAL_DESTINATIONS,
  parseEgressDenials,
  parseStageLog,
  renderEgressDenials,
  unavailableStageLog,
  type StageLog,
} from "../src/egress-denials.js";

// Lines are in the format image/proxy/generate-squid-conf.sh writes: timestamp, result/status, CONNECT authority.
const DENIED_AT = 1_732_950_000;

function line(result: string, authority: string, millis = "000", seconds = DENIED_AT): string {
  return `${seconds}.${millis} ${result}/403 ${authority}`;
}

function complete(stage: string, log: string): StageLog {
  return { stage, status: "complete", denials: parseEgressDenials(log, stage) };
}

describe("parseEgressDenials", () => {
  it("counts denied CONNECT requests per destination with the first and last time they were seen", () => {
    const log = [
      line("TCP_DENIED", "evil.example:443", "100"),
      line("TCP_DENIED", "evil.example:443", "900", DENIED_AT + 5),
      line("TCP_DENIED", "other.example:8443", "000", DENIED_AT + 6),
    ].join("\n");

    expect(parseEgressDenials(log, "agent")).toEqual([
      {
        stage: "agent",
        destination: "evil.example:443",
        count: 2,
        first_seen: new Date(DENIED_AT * 1000 + 100).toISOString(),
        last_seen: new Date((DENIED_AT + 5) * 1000 + 900).toISOString(),
      },
      {
        stage: "agent",
        destination: "other.example:8443",
        count: 1,
        first_seen: new Date((DENIED_AT + 6) * 1000).toISOString(),
        last_seen: new Date((DENIED_AT + 6) * 1000).toISOString(),
      },
    ]);
  });

  it("ignores allowed tunnels and squid's own messages", () => {
    const log = [
      line("TCP_TUNNEL", "api.anthropic.com:443"),
      "2026/11/30 07:00:00| Starting Squid Cache",
      line("TCP_DENIED", "evil.example:443"),
    ].join("\n");

    expect(parseEgressDenials(log, "agent").map((denial) => denial.destination)).toEqual(["evil.example:443"]);
  });

  it("lowercases the host name", () => {
    expect(parseEgressDenials(line("TCP_DENIED", "Evil.EXAMPLE:443"), "deps")[0]?.destination).toBe("evil.example:443");
  });

  it("records an authority that is not host:port as unrecognized, so a path or query never reaches the artifact", () => {
    const denials = parseEgressDenials(line("TCP_DENIED", "evil.example:443/steal?token=SECRET123"), "agent");
    const rendered = renderEgressDenials([{ stage: "agent", status: "complete", denials }]).bytes.toString("utf8");

    expect(denials[0]?.destination).toBe("(unrecognized)");
    expect(rendered).not.toContain("steal");
    expect(rendered).not.toContain("SECRET123");
  });

  it("rejects a port above 65535 as unrecognized", () => {
    expect(parseEgressDenials(line("TCP_DENIED", "evil.example:70000"), "agent")[0]?.destination).toBe("(unrecognized)");
  });
});

describe("parseStageLog", () => {
  it("is complete when the read exited zero", () => {
    const log = parseStageLog("deps", `${line("TCP_DENIED", "evil.example:443")}\n`, 0);

    expect(log.status).toBe("complete");
    expect(log.denials).toHaveLength(1);
  });

  it("is truncated when the read exited non-zero with output, and drops the cut last line", () => {
    const cut = `${line("TCP_DENIED", "evil.example:443")}\n${line("TCP_DENIED", "evil.exa")}`;

    const log = parseStageLog("agent", cut, 1);

    expect(log.status).toBe("truncated");
    expect(log.denials.map((denial) => denial.destination)).toEqual(["evil.example:443"]);
  });

  it("is unavailable when the read exited non-zero with no output", () => {
    expect(parseStageLog("publish", "", 1)).toEqual({ stage: "publish", status: "unavailable", denials: [] });
  });

  it("builds an unavailable stage log", () => {
    expect(unavailableStageLog("agent")).toEqual({ stage: "agent", status: "unavailable", denials: [] });
  });
});

describe("renderEgressDenials", () => {
  it("writes the total count across stages, each stage's status, and the destinations", () => {
    const logs = [complete("deps", line("TCP_DENIED", "evil.example:443")), complete("publish", line("TCP_DENIED", "evil.example:443") + "\n" + line("TCP_DENIED", "evil.example:443"))];

    const { bytes, count } = renderEgressDenials(logs);
    const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;

    expect(count).toBe(3);
    expect(value).toMatchObject({
      schema_version: 1,
      denied_count: 3,
      destinations_truncated: false,
      logs: [{ stage: "deps", status: "complete" }, { stage: "publish", status: "complete" }],
    });
    expect(value.destinations).toEqual([...logs[0]!.denials, ...logs[1]!.denials]);
    expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
  });

  it("states an unavailable or truncated log in the record", () => {
    const { bytes } = renderEgressDenials([unavailableStageLog("deps"), { stage: "agent", status: "truncated", denials: [] }]);

    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({
      logs: [{ stage: "deps", status: "unavailable" }, { stage: "agent", status: "truncated" }],
    });
  });

  it("writes an empty record when nothing was denied, so the artifact still states that", () => {
    const { bytes, count } = renderEgressDenials([complete("deps", "")]);

    expect(count).toBe(0);
    expect(JSON.parse(bytes.toString("utf8"))).toEqual({
      schema_version: 1,
      denied_count: 0,
      destinations_truncated: false,
      logs: [{ stage: "deps", status: "complete" }],
      destinations: [],
    });
  });

  it("caps the listed destinations but keeps the full count", () => {
    const log = Array.from({ length: MAX_DENIAL_DESTINATIONS + 5 }, (_value, index) =>
      line("TCP_DENIED", `host${index}.example:443`, "000", DENIED_AT + index)).join("\n");

    const { bytes, count } = renderEgressDenials([complete("agent", log)]);
    const value = JSON.parse(bytes.toString("utf8")) as { destinations: unknown[]; destinations_truncated: boolean; denied_count: number };

    expect(count).toBe(MAX_DENIAL_DESTINATIONS + 5);
    expect(value.denied_count).toBe(MAX_DENIAL_DESTINATIONS + 5);
    expect(value.destinations).toHaveLength(MAX_DENIAL_DESTINATIONS);
    expect(value.destinations_truncated).toBe(true);
  });

  it("stays inside the output reserve even at the worst case: every listed destination at the longest name", () => {
    const longHost = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(60)}`;
    const log = Array.from({ length: MAX_DENIAL_DESTINATIONS + 10 }, (_value, index) =>
      `${DENIED_AT + index}.999 TCP_DENIED/403 ${longHost.slice(0, 250)}${String(index).padStart(3, "0")}:65535`).join("\n");
    const logs = [complete("deps", log), complete("agent", log), complete("publish", log)];

    const { bytes } = renderEgressDenials(logs);

    expect(bytes.length).toBeLessThan(DENIAL_RESERVE_BYTES);
  });

  it("names the artifact file", () => {
    expect(EGRESS_DENIAL_ARTIFACT).toBe("egress-denials.json");
  });
});
