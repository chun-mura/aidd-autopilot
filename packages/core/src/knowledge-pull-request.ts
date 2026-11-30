import { isKnowledgeFile } from "@aidd-autopilot/contracts";

/**
 * Fixed texts for knowledge proposals (Issue #30). Only values the runner verified (paths, line counts) and the
 * model's summary reach GitHub here; the summary is shortened, quoted, and cannot mention anyone or hide markup.
 */

export const KNOWLEDGE_LABEL = "aidd:knowledge";
export const MAX_KNOWLEDGE_SUMMARY_CHARACTERS = 2000;
const ANY_KNOWLEDGE_FILE = ["CLAUDE.md", "AGENTS.md", "docs/**"];

/** Knowledge-file paths from an artifact written by the runner parent, or [] when it is absent or malformed. */
function knowledgePaths(value: string | undefined): string[] {
  if (value === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((path): path is string => typeof path === "string" && isKnowledgeFile(path, ANY_KNOWLEDGE_FILE)) : [];
  } catch {
    return [];
  }
}

/** The sentence added to a work pull request that changes knowledge files, or undefined when it changes none. */
export function knowledgeFileNotice(touchedArtifact: string | undefined): string | undefined {
  const paths = knowledgePaths(touchedArtifact);
  if (paths.length === 0) return undefined;
  return `この PR は知識ファイル (${paths.map((path) => `\`${path}\``).join(", ")}) を変更しています。次の run からの指示が変わります`;
}

export interface KnowledgeFileChange { path: string; added_lines: number }

/** The verified files and added lines of the knowledge branch, or undefined when the artifact is not usable. */
export function knowledgeFileChanges(value: string | undefined): KnowledgeFileChange[] | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const changes = parsed.filter((entry): entry is KnowledgeFileChange => typeof entry === "object" && entry !== null
      && typeof entry.path === "string" && isKnowledgeFile(entry.path, ANY_KNOWLEDGE_FILE)
      && Number.isSafeInteger(entry.added_lines) && entry.added_lines >= 0);
    return changes.length === parsed.length ? changes : undefined;
  } catch {
    return undefined;
  }
}

export function knowledgePullRequestTitle(issueNumber: number): string {
  return `知見: #${issueNumber}`;
}

export function knowledgePullRequestBody(input: {
  issue_number: number;
  work_pull_request_url: string;
  files: KnowledgeFileChange[];
  summary: string | undefined;
}): string {
  return [
    "この PR は次の run から読まれる指示を変えます。自動ではマージされません。内容がモデルの出力で、Issue の本文の影響を受けうることを前提にレビューしてください。",
    "",
    `- 元の Issue: #${input.issue_number}`,
    `- 作業の PR: ${input.work_pull_request_url}`,
    "- 変更したファイル:",
    ...input.files.map((file) => `  - \`${file.path}\` (+${file.added_lines} 行)`),
    ...(input.summary === undefined ? [] : ["", "モデルの要約:", "", quoteSummary(input.summary)]),
  ].join("\n");
}

/** Line breaks Markdown or a renderer may honour: CRLF, a bare CR or LF, and the Unicode line and paragraph separators. */
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;
/** Other control characters, and the invisible bidi and zero-width characters that can make quoted text read as something else. */
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * The model's summary as an inert quote: cut to the length limit, control and invisible characters removed, `@` made
 * unable to mention, `<` escaped so no HTML comment or tag can hide text, and every line (however it was broken) quoted.
 */
export function quoteSummary(summary: string): string {
  const shortened = [...summary].slice(0, MAX_KNOWLEDGE_SUMMARY_CHARACTERS).join("");
  return shortened
    .split(LINE_BREAK)
    .map((line) => `> ${line.replace(INVISIBLE, "").replaceAll("@", "@\u200b").replaceAll("<", "&lt;")}`)
    .join("\n");
}

export function knowledgeFailureComment(knowledgeBranch: string): string {
  return `知見の PR を作れませんでした (branch \`${knowledgeBranch}\`)。この PR の結果には影響しません。`;
}
