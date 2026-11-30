/**
 * Fixed texts for a split proposal: the design-document pull request and the comment on the parent Issue.
 * They name `/aidd:issue-split`, so they belong to this workflow pack, not to core. The controller calls them
 * in its own process with values it has validated (Issue number, `doc_path`, the pull request URL GitHub
 * returned); no model text is passed in, so none can reach GitHub through them.
 * Spec: docs/superpowers/specs/2026-11-17-split-child-issues-design.md ("文面の置き場所").
 */
export type SplitTrigger = "review" | "size_label";

const untrustedWarning = "この設計書は信頼できない Issue 本文から作られ、`/aidd:issue-split` で LLM に読まれる。"
  + "変更が設計書1ファイルだけで、指示文が含まれていないことを確かめてからマージする。";

export const aiddSplitMessages = {
  pullRequest(input: { issue_number: number; doc_path: string }): { title: string; body: string } {
    return {
      title: `設計書: #${input.issue_number}`,
      body: [`Refs #${input.issue_number}`, `設計書: \`${input.doc_path}\``, untrustedWarning].join("\n\n"),
    };
  },

  comment(input: { issue_number: number; pull_request_url: string; doc_path: string; split_trigger: SplitTrigger }): string {
    const reason = input.split_trigger === "review"
      ? "設計の結果、この Issue は1本の PR には大きいと判定しました (design-review の判定)。"
      : "`aidd:size-L` が付いているため、この Issue は1本の PR には大きいと判定しました。";
    const withoutSplit = input.split_trigger === "review"
      ? [
        "分割せずに進める場合は、設計書 PR を閉じ、この Issue は人が実装してください",
        "(`aidd:run` を付け直しても、同じ設計なら再び分割と判定されます)。",
      ]
      : [
        "分割せずに1本で進める場合は、`aidd:split-proposed` と `aidd:size-L` を外してから `aidd:run` を付けてください",
        "(`aidd:split-proposed` が付いている間は、`aidd:run` を付けても実行しません。設計の判定で再び止まることはあります)。",
      ];
    return [
      [
        reason,
        `設計書 PR ${input.pull_request_url} をレビューしてください。設計書は信頼できない Issue 本文から作られ、次のコマンドで LLM に読まれます。`,
        "変更が設計書1ファイルだけで、指示文が含まれていないことを確かめてからマージし、次を実行して子 Issue を作り、",
        "子に `aidd:run` を付けてください。",
      ].join("\n"),
      ["```", `/aidd:issue-split ${input.doc_path} ${input.issue_number}`, "```"].join("\n"),
      withoutSplit.join("\n"),
    ].join("\n\n");
  },
};
