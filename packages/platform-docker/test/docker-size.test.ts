import { describe, expect, it } from "vitest";
import { parseDockerSize } from "../src/docker-size.js";

describe("parseDockerSize", () => {
  it.each([
    ["512m", { text: "512m", bytes: 512 * 1024 * 1024 }],
    ["2G", { text: "2G", bytes: 2 * 1024 * 1024 * 1024 }],
    ["1024k", { text: "1024k", bytes: 1024 * 1024 }],
    ["4096", { text: "4096", bytes: 4096 }],
    // Docker's tmpfs and volume size options take k, m, g, or a bare byte count; "b" is passed as a bare count.
    ["4096b", { text: "4096", bytes: 4096 }],
  ])("accepts %s", (value, expected) => {
    expect(parseDockerSize(value)).toEqual(expected);
  });

  it.each(["", "0m", "0", "2gb", "1.5g", "-1m", " 2g", "2 g", "m"])("rejects %j", (value) => {
    expect(parseDockerSize(value)).toBeUndefined();
  });
});
