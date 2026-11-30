import { describe, expect, it } from "vitest";
import { latestSlotAtOrBefore, parseCron } from "../src/cron.js";

const at = (iso: string): Date => new Date(iso);
const latest = (cron: string, iso: string): string | undefined => latestSlotAtOrBefore(parseCron(cron), at(iso))?.toISOString();

describe("parseCron", () => {
  it.each([
    ["* * * *", "five fields"],
    ["* * * * * *", "five fields"],
    ["60 * * * *", "minute"],
    ["* 24 * * *", "hour"],
    ["* * 0 * *", "day"],
    ["* * 32 * *", "day"],
    ["* * * 13 *", "month"],
    ["* * * * 7", "weekday"],
    ["*/0 * * * *", "step"],
    ["5-1 * * * *", "range"],
    ["1,,2 * * * *", "minute"],
    ["@daily", "five fields"],
    ["0 0 * JAN *", "month"],
    ["0 0 L * *", "day"],
  ])("rejects %s", (expression, message) => {
    expect(() => parseCron(expression)).toThrow(message);
  });

  it("accepts numbers, *, ranges, lists, and steps", () => {
    const cron = parseCron("*/15 1-5 1,3 * 0-6/2");
    expect([...cron.minutes]).toEqual([0, 15, 30, 45]);
    expect([...cron.hours]).toEqual([1, 2, 3, 4, 5]);
    expect([...cron.days]).toEqual([1, 3]);
    expect([...cron.months]).toEqual([]);
    expect([...cron.weekdays]).toEqual([0, 2, 4, 6]);
    expect([...parseCron("0-30/10 * * * *").minutes]).toEqual([0, 10, 20, 30]);
  });

  it("rejects a single number with a step", () => {
    expect(() => parseCron("5/10 * * * *")).toThrow("minute");
  });
});

describe("latestSlotAtOrBefore (UTC)", () => {
  it("returns the instant itself when it is a slot", () => {
    expect(latest("0 1 * * 1", "2026-11-30T01:00:00.000Z")).toBe("2026-11-30T01:00:00.000Z");
  });

  it("returns the most recent earlier slot, ignoring seconds", () => {
    expect(latest("*/15 * * * *", "2026-11-30T10:44:59.999Z")).toBe("2026-11-30T10:30:00.000Z");
    expect(latest("0 1 * * 1", "2026-11-30T00:59:00Z")).toBe("2026-11-23T01:00:00.000Z");
  });

  it("matches day OR weekday when both are restricted, like POSIX cron", () => {
    // 2026-11-30 is a Monday. Day 15 or any Friday.
    expect(latest("0 0 15 * 5", "2026-11-30T12:00:00Z")).toBe("2026-11-27T00:00:00.000Z");
    expect(latest("0 0 15 * 5", "2026-11-16T12:00:00Z")).toBe("2026-11-15T00:00:00.000Z");
  });

  it("restricts by day only when the weekday is *", () => {
    expect(latest("30 6 1 * *", "2026-11-30T12:00:00Z")).toBe("2026-11-01T06:30:00.000Z");
  });

  it("handles month ends, leap years, and the turn of the year", () => {
    expect(latest("0 0 31 * *", "2026-12-01T00:00:00Z")).toBe("2026-10-31T00:00:00.000Z");
    expect(latest("0 0 29 2 *", "2026-11-30T00:00:00Z")).toBe("2024-02-29T00:00:00.000Z");
    expect(latest("59 23 31 12 *", "2027-01-01T00:00:00Z")).toBe("2026-12-31T23:59:00.000Z");
  });

  it("computes in UTC whatever the process time zone", () => {
    expect(latest("0 9 * * *", "2026-11-30T08:59:00+00:00")).toBe("2026-11-29T09:00:00.000Z");
  });

  it("returns undefined for an expression that never matches", () => {
    expect(latest("0 0 31 2 *", "2026-11-30T00:00:00Z")).toBeUndefined();
  });
});
