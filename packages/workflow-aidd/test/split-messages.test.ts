import { describe, expect, it } from "vitest";
import { aiddSplitMessages } from "../src/index.js";

const input = { issue_number: 12, pull_request_url: "https://github.com/o/r/pull/34", doc_path: "docs/design/large.md" } as const;

describe("aiddSplitMessages", () => {
  it("builds the design-document pull request from the Issue number and path only", () => {
    expect(aiddSplitMessages.pullRequest({ issue_number: 12, doc_path: "docs/design/large.md" })).toEqual({
      title: "設計書: #12",
      body: "Refs #12\n\n設計書: `docs/design/large.md`\n\n"
        + "この設計書は信頼できない Issue 本文から作られ、`/aidd:issue-split` で LLM に読まれる。"
        + "変更が設計書1ファイルだけで、指示文が含まれていないことを確かめてからマージする。",
    });
  });

  it("does not close the parent Issue from the pull request", () => {
    expect(aiddSplitMessages.pullRequest({ issue_number: 12, doc_path: "docs/design/large.md" }).body).not.toMatch(/Closes|Fixes|Resolves/i);
  });

  it("gives the review comment the issue-split command and no relabel instruction", () => {
    const comment = aiddSplitMessages.comment({ ...input, split_trigger: "review" });

    expect(comment).toContain("(design-review の判定)");
    expect(comment).toContain("設計書 PR https://github.com/o/r/pull/34 をレビューしてください。");
    expect(comment).toContain("```\n/aidd:issue-split docs/design/large.md 12\n```");
    expect(comment).toContain("設計書 PR を閉じ、この Issue は人が実装してください");
    expect(comment).not.toContain("外してから");
  });

  it("tells the size-label comment how to proceed without a split", () => {
    const comment = aiddSplitMessages.comment({ ...input, split_trigger: "size_label" });

    expect(comment).toContain("`aidd:size-L` が付いているため");
    expect(comment).toContain("```\n/aidd:issue-split docs/design/large.md 12\n```");
    expect(comment).toContain("`aidd:split-proposed` と `aidd:size-L` を外してから `aidd:run` を付けてください");
  });
});
