import { describe, expect, it } from "vitest";
import {
  EGRESS_DENIAL_ARTIFACT,
  MAX_DENIAL_DESTINATIONS,
  parseEgressDenials,
  renderEgressDenials,
} from "../src/egress-denials.js";

// Lines are in the format image/proxy/generate-squid-conf.sh writes: timestamp, result/status, CONNECT authority.
const DENIED_AT = 1_732_950_000;

function line(result: string, authority: string, millis = "000", seconds = DENIED_AT): string {
  return `${seconds}.${millis} ${result}/403 ${authority}`;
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

    const denials = parseEgressDenials(log, "agent");

    expect(denials.map((denial) => denial.destination)).toEqual(["evil.example:443"]);
  });

  it("lowercases the host name", () => {
    const denials = parseEgressDenials(line("TCP_DENIED", "Evil.EXAMPLE:443"), "deps");

    expect(denials[0]?.destination).toBe("evil.example:443");
  });

  it("records an authority that is not host:port as unrecognized, so a path or query never reaches the artifact", () => {
    const log = line("TCP_DENIED", "evil.example:443/steal?token=SECRET123");

    const denials = parseEgressDenials(log, "agent");
    const rendered = renderEgressDenials(denials).bytes.toString("utf8");

    expect(denials[0]?.destination).toBe("(unrecognized)");
    expect(rendered).not.toContain("steal");
    expect(rendered).not.toContain("SECRET123");
  });

  it("rejects a port above 65535 as unrecognized", () => {
    const denials = parseEgressDenials(line("TCP_DENIED", "evil.example:70000"), "agent");

    expect(denials[0]?.destination).toBe("(unrecognized)");
  });
});

describe("renderEgressDenials", () => {
  it("writes the total count and the destinations, with a trailing newline", () => {
    const denials = parseEgressDenials([
      line("TCP_DENIED", "evil.example:443"),
      line("TCP_DENIED", "evil.example:443"),
    ].join("\n"), "publish");

    const { bytes, count } = renderEgressDenials(denials);
    const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;

    expect(count).toBe(2);
    expect(value).toMatchObject({ schema_version: 1, denied_count: 2, truncated: false });
    expect(value.destinations).toEqual(denials);
    expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
  });

  it("writes an empty record when nothing was denied, so the artifact still states that", () => {
    const { bytes, count } = renderEgressDenials([]);

    expect(count).toBe(0);
    expect(JSON.parse(bytes.toString("utf8"))).toEqual({ schema_version: 1, denied_count: 0, truncated: false, destinations: [] });
  });

  it("caps the listed destinations but keeps the full count", () => {
    const log = Array.from({ length: MAX_DENIAL_DESTINATIONS + 5 }, (_value, index) =>
      line("TCP_DENIED", `host${index}.example:443`, "000", DENIED_AT + index)).join("\n");

    const { bytes, count } = renderEgressDenials(parseEgressDenials(log, "agent"));
    const value = JSON.parse(bytes.toString("utf8")) as { destinations: unknown[]; truncated: boolean; denied_count: number };

    expect(count).toBe(MAX_DENIAL_DESTINATIONS + 5);
    expect(value.denied_count).toBe(MAX_DENIAL_DESTINATIONS + 5);
    expect(value.destinations).toHaveLength(MAX_DENIAL_DESTINATIONS);
    expect(value.truncated).toBe(true);
  });

  it("names the artifact file", () => {
    expect(EGRESS_DENIAL_ARTIFACT).toBe("egress-denials.json");
  });
});
