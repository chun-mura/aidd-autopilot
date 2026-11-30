# 実 Docker 試験の記録: レビューのリスク判定 (review_risk) (2026-11-30)

## 位置づけ

この文書は、Issue #24「PR にリスクの振り分けラベルと確認観点を付ける (自動承認なし)」の実装 (PR #75) について、
**実行した手順・結果・試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-harness-verify.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、独立レビューの指摘を直した最終のコード (commit `e877736`) の上で実行し、exit 0。
  19 ファイルすべて成功、97 件成功・1 件 skipped・1 件 todo (計 99 件)。
- `tests/docker/harness-verify.test.ts` で、実コンテナについて次を確かめた。
  - stub claude は `risk` フェーズ (プロンプトに `<HIGH_RISK_AREAS>` の区切りがある) でコミットせず、schema に合う低リスクの判定を返した。
    run は `succeeded` になり、成果物 `review_risk` に `model` (low・理由・観点) が残り、`review_risk_error` は無かった
  - request の `review_risk.high_risk_paths: ["state.txt"]` を、**ingest stage** が全コミットに照らして一致を報告し、runner の親がそれを
    `result.json` の `risk_path_matches: ["state.txt"]` に書いた (agent stage の値ではない)
  - controller の `reviewRiskOutcome` を同じ結果に当てると、モデルは low でも `aidd:risk-high`・`apply: true` (label モード) になり、
    PR 本文の節に「ingest がすべてのコミットで照合」した `state.txt` と確認観点のチェックリストが出た
- `tests/docker/staged-run.test.ts` (汎用の stub `fake-claude`) で、全フェーズ共通の JSON は strict な risk schema に合わず、
  run は `succeeded` のまま `review_risk_error: invalid_risk_artifact` が残ること、`risk_path_matches: []` が書かれること、
  controller がそれを高リスク (shadow なのでラベルは付けない) として扱うことを確かめた
- 実モデルでの `risk` フェーズの出力の質と、実 GitHub でのラベル作成・付与と PR 本文の表示は未確認 (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:ffa2200c7841358f74619e319abcfc6e5241a039465b211d00198dd678eeed21` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `e877736` (branch `feat/review-risk-labels`、origin/main `bcc2be4` 以降の #28 を取り込み済み) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` (commit `97191b2`) | exit 0 | 独立レビュー前の版。runner `sha256:729564f9…` |
| 2 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest run --workspace vitest.workspace.ts --project docker --no-file-parallelism tests/docker/harness-verify.test.ts tests/docker/staged-run.test.ts` | 3 件成功 | 版 1 の上 |
| 3 | `npm run test:docker` (版 1) | exit 1、96 passed / 1 failed / 1 skipped / 1 todo | 失敗は `limits.test.ts` の OOM 試験の 120 秒 timeout。この変更と関係しない試験で、下の最終の実行では通った。参考の記録 |
| 4 | `scripts/build-image.sh` (commit `e877736`) | exit 0 | 最終の版。上の表の digest |
| 5 | `npm run test:docker` (最終の版) | **exit 0、19 files、97 passed / 1 skipped / 1 todo** | 256.6 秒 |
| 6 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 通過 / 1272 passed / 64 passed | 最終の版。`npm test` は sandbox の外で実行 (webhook 試験の localhost listen) |

## 変えた docker 試験と stub

- `tests/docker/fixtures/harness-claude/claude`: `risk` フェーズではコミットせず、schema に合う判定を返す
- `tests/docker/fixtures/fake-claude/claude`・`probe-claude/claude`・`hostile-claude/claude`: `risk` フェーズではコミットも書き込みもしない。
  `risk` フェーズは読み取り専用で、HEAD か作業ツリーが変わると workflow が `risk_phase_modified_workspace` で run を止めるため
  (独立レビューの指摘 1 の修正)。`hostile-claude` は `risk` フェーズでは注入された命令を実行しない (それまでのフェーズの probe の結果を保つため)
- `tests/docker/harness-verify.test.ts`: request に `review_risk` を足し、`review_risk` 成果物・`risk_path_matches`・controller の節を検査する
- `tests/docker/staged-run.test.ts`: 汎用 stub での `review_risk_error` と高リスクの扱いを検査する

## 試験で見えたこと

- 版 1 の全体実行で `limits.test.ts` の OOM 試験が 120 秒の timeout に当たった。最終の版の全体実行では通った。メモリの上限に達するまでの時間が
  ホストの負荷で揺れるためと見ている (未確認)。この変更は limits の設定に触れていない
- `risk` フェーズの「読み取り専用」はプロンプトだけでは守られない (独立レビューの指摘 1)。claude には Write・Edit・Skill・Agent を渡さないが、
  Bash は残るので、本当の防御は workflow の HEAD・作業ツリーの比較である。コミットした場合に run が止まり PR が作られないことは単体試験で確かめた。
  実 Docker でコミットさせる stub での確認はしていない

## 未確認

- 実モデル (claude) が `risk` フェーズで schema に合う判定を返すか、その質。sandbox リポジトリでの実機確認が必要
- 実 GitHub でのラベルの作成・付与 (`POST /repos/{owner}/{repo}/labels`・`POST /repos/{owner}/{repo}/issues/{n}/labels`) と、PR 本文の「## リスク判定」節の表示
- `risk` フェーズがコミットした場合に止まることの実 Docker での確認 (単体試験のみ)
- claude CLI が `--json-schema` の `maxLength`・`pattern` (bidi・ゼロ幅の除外) をどこまで守るか。守られなくても workflow と controller の検査で拒否する
