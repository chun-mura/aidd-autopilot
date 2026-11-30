import { isKnowledgeFile, type RunRequest } from "@aidd-autopilot/contracts";
import { containsToolMarkup, isFindingId } from "./phase-schemas.js";

/**
 * The knowledge phase (Issue #30). The model returns aidd:knowledge-proposal's JSON; everything after that is this
 * code: the proposals are checked against the pinned settings, applied to the base commit's files with the skill's
 * heading rule, and committed on the knowledge branch by the writer. The model never writes a file or a commit.
 */

export type KnowledgeSettings = NonNullable<RunRequest["knowledge"]>;

export interface KnowledgeProposal { path: string; rationale: string; evidence: string[]; change: string; }
export interface KnowledgeArtifact { proposals: KnowledgeProposal[]; summary: string; }

/** The base commit's version of a file: absent, a regular file's text, or anything else (link, directory, binary). */
export type BaseFile = { kind: "absent" } | { kind: "file"; text: string } | { kind: "unsupported" };

export interface KnowledgeWriter {
  readBaseFile(input: { cwd: string; base: string; path: string }): Promise<BaseFile>;
  /** Creates `branch` at a new commit on top of `base` that writes `files`. Never touches the work tree or HEAD. */
  writeBranch(input: { cwd: string; base: string; branch: string; files: Array<{ path: string; content: string }>; message: string }): Promise<void>;
}

export const MAX_KNOWLEDGE_PROPOSALS = 5;
export const MAX_KNOWLEDGE_SUMMARY_LENGTH = 2000;
const HEADING = /^(#{1,6})[ \t]+\S/;

export function isKnowledgeArtifact(value: unknown): value is KnowledgeArtifact {
  return isRecord(value) && Array.isArray(value.proposals) && value.proposals.length <= MAX_KNOWLEDGE_PROPOSALS
    && value.proposals.every(isProposal)
    && typeof value.summary === "string" && value.summary.trim().length > 0
    && value.summary.length <= MAX_KNOWLEDGE_SUMMARY_LENGTH && !containsToolMarkup(value.summary);
}

function isProposal(value: unknown): value is KnowledgeProposal {
  return isRecord(value) && typeof value.path === "string" && value.path.length > 0 && typeof value.rationale === "string"
    && value.rationale.length > 0 && !containsToolMarkup(value.rationale)
    && Array.isArray(value.evidence) && value.evidence.length > 0
    && value.evidence.every((id) => typeof id === "string" && isFindingId(id))
    && typeof value.change === "string" && !containsToolMarkup(value.change);
}

export type KnowledgePlan = { files: Array<{ path: string; content: string }> } | { skipped: string };

/**
 * Checks the proposals against the run's settings and builds each file's new content from the base commit. Any
 * failed check drops the whole proposal set: a partial set would no longer be what the skill weighed against the limits.
 */
export async function planKnowledge(input: {
  artifact: KnowledgeArtifact;
  settings: KnowledgeSettings;
  /** Ids of the run materials the prompt passed; evidence must name one of them. */
  materialIds: ReadonlySet<string>;
  readBaseFile: (path: string) => Promise<BaseFile>;
}): Promise<KnowledgePlan> {
  const { artifact, settings } = input;
  if (artifact.proposals.length === 0) return { skipped: "no_proposals" };
  let lines = 0;
  let bytes = 0;
  for (const proposal of artifact.proposals) {
    if (!isKnowledgeFile(proposal.path, settings.paths)) return { skipped: "path_not_allowed" };
    if (!proposal.evidence.every((id) => input.materialIds.has(id))) return { skipped: "unknown_evidence" };
    const changeLines = proposal.change.split("\n");
    if (!HEADING.test(changeLines[0] ?? "") || !changeLines.slice(1).some((line) => line.trim().length > 0)) {
      return { skipped: "invalid_change" };
    }
    // The skill's own accounting: one separator line and two bytes per proposal on top of the change.
    lines += changeLines.length + 1;
    bytes += Buffer.byteLength(proposal.change, "utf8") + 2;
  }
  if (lines > settings.max_added_lines || bytes > settings.max_bytes) return { skipped: "over_limit" };

  const contents = new Map<string, string | undefined>();
  for (const proposal of artifact.proposals) {
    if (!contents.has(proposal.path)) {
      const base = await input.readBaseFile(proposal.path);
      if (base.kind === "unsupported") return { skipped: "unsupported_file" };
      // Appending to a file without a final newline changes its last line, which ingest refuses as not append-only.
      if (base.kind === "file" && base.text.length > 0 && !base.text.endsWith("\n")) return { skipped: "no_final_newline" };
      contents.set(proposal.path, base.kind === "file" ? base.text : undefined);
    }
    contents.set(proposal.path, applyKnowledgeChange(contents.get(proposal.path), proposal.change));
  }
  return { files: [...contents].map(([path, content]) => ({ path, content: content ?? "" })) };
}

/**
 * aidd:knowledge-proposal's placement rule. When the change's first line equals exactly one heading line of the file,
 * the rest is added at the end of that section (before the next heading of the same or a higher level, ahead of the
 * blank lines that separate it). Otherwise the whole change is a new section at the end of the file.
 */
export function applyKnowledgeChange(existing: string | undefined, change: string): string {
  const changeLines = change.replace(/\n+$/, "").split("\n");
  if (existing === undefined || existing.length === 0) return `${changeLines.join("\n")}\n`;
  const lines = (existing.endsWith("\n") ? existing.slice(0, -1) : existing).split("\n");
  const heading = changeLines[0]!;
  const matches = lines.flatMap((line, index) => line === heading ? [index] : []);
  const level = HEADING.exec(heading)?.[1]?.length;
  if (matches.length === 1 && level !== undefined) {
    const start = matches[0]!;
    let end = lines.findIndex((line, index) => index > start && (HEADING.exec(line)?.[1]?.length ?? 7) <= level);
    if (end < 0) end = lines.length;
    while (end > start + 1 && lines[end - 1]!.trim().length === 0) end -= 1;
    lines.splice(end, 0, ...changeLines.slice(1));
    return `${lines.join("\n")}\n`;
  }
  const separator = lines.at(-1)!.trim().length === 0 ? [] : [""];
  return `${[...lines, ...separator, ...changeLines].join("\n")}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
