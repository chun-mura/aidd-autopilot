import { describe, expect, it } from "vitest";
import { quoteSummary } from "../src/knowledge-pull-request.js";

describe("quoteSummary", () => {
  it.each([
    ["a bare CR", "ok\r## injected"],
    ["CRLF", "ok\r\n## injected"],
    ["a line separator", "ok\u2028## injected"],
    ["a paragraph separator", "ok\u2029## injected"],
  ])("keeps every line after %s inside the quote", (_name, summary) => {
    const quoted = quoteSummary(summary);
    expect(quoted.split("\n")).toEqual(["> ok", "> ## injected"]);
    expect(quoted).not.toMatch(/[\r\u2028\u2029]/);
  });

  it("removes other control, bidi, and zero-width characters before neutralizing mentions and markup", () => {
    expect(quoteSummary("a\u0000b\u001bc\u202ed\u200be\u2066f\ufeffg @user <!--x-->")).toBe("> abcdefg @\u200buser &lt;!--x-->");
  });

  it("keeps tabs", () => {
    expect(quoteSummary("a\tb")).toBe("> a\tb");
  });
});
