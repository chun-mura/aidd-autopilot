import { stripInvisibleCharacters } from "@aidd-autopilot/contracts";
import { toolMarkupPattern } from "./phase-schemas.js";

/**
 * Makes text written outside the run (a review on GitHub, command output) safe to quote in a prompt: escape
 * sequences and control characters (except tab and newline), and invisible characters that can hide or reorder
 * text (zero-width, bidi controls, BOM, Unicode tags) are removed, and tool-call markup is defused.
 */
export function sanitizeUntrustedText(raw: string): string {
  // CSI and OSC escape sequences, then any other escape, then invisible characters (shared with the PR body text).
  return stripInvisibleCharacters(raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""))
    .replace(new RegExp(toolMarkupPattern, "g"), (match) => match.replace("<", "&lt;"));
}

/**
 * Replaces every spelling of a delimiter tag's name (any case, with spaces, hyphens, or underscores between its
 * words) so the data cannot open or close the block it is quoted in. `words` are the tag's words, e.g.
 * ["untrusted", "review"] for UNTRUSTED_REVIEW.
 */
export function withoutTagName(text: string, words: readonly string[], replacement: string): string {
  const pattern = new RegExp(words.map(escapeRegExp).join("[\\s_-]*"), "giu");
  return text.replace(pattern, replacement);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
