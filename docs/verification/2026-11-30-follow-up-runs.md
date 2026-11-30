# 実 Docker 試験の記録: follow-up run (PR のレビューへの追従) (2026-11-30)

## 位置づけ

この文書は、Issue #22「PR のレビューコメントに follow-up run で追従する」の実装 (PR #76) について、
**実行した手順・結果・試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-harness-verify.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- 最終の `npm run test:docker` は、origin/main (#75 のマージ後) を取り込んだ head の上で実行した。結果: exit 0、20 ファイルすべて成功、101 件成功・1 件 skipped・1 件 todo (計 103 件)。終了後、run ラベルの付いた container は 0 件
- 追加した `tests/docker/follow-up.test.ts` (4 件) で、実コンテナについて次を確かめた。
  - follow-up run の seed が PR の先頭 (dispatch 時に固定した `head_sha`) から始まる (`launch` が返す `base_sha` = 固定した sha)。
    agent stage の commit を ingest が受理し、publish stage がローカルの bare remote の既存 branch に fast-forward で push する。
    以前の先頭は新しい先頭の祖先で、fixed の evidence の commit も新しい先頭の祖先になっている
  - base の bundle を準備した後に remote の branch を別の commit に進めると、publish stage は push せず、
    結果は `failed` (`runner_stage_failed`、message に `code=branch-moved`) で終わり、remote の branch は人が進めた commit のまま
  - `no_changes` の結果は ingest で検証され (bundle は無い)、publish は起動せず、remote の branch は変わらない。dispositions は結果に残る
  - agent stage の最中に停止 (停止の marker を立て、run のラベルの付いた container を消す。tick が lock を持つ間に
    `controller stop` が行うことと同じ) すると、push されず、ラベル付きの資源は残らない。runner の結果は `failed`
    (`runner_stage_failed`) で、run を blocked にするのは controller の停止の処理 (`tests/docker/ops-stop.test.ts` が確かめる部分)
- 実 GitHub での review の読み取り・返信・ラベル、実モデルでの修正の質は未確認 (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image (最終) | `sha256:8c0441ace68162c572f9a650ba422da2a2e86c5f37a40aa7a5028db30e7a27ec` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード (最終) | `f5f5a03` + 試験の修正 1 件 (branch `feat/follow-up-runs`、origin/main `f6f8978` = #75 のマージ後を取り込み済み) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` (#75 の取り込み前、`2422759`) | exit 0 | runner `sha256:68282cc898dfe35747b6421d9f4602edab7f9241b9e48079b04be098bac698d4` |
| 2 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest run --workspace vitest.workspace.ts --project docker --no-file-parallelism tests/docker/follow-up.test.ts` | 1回目 3 件成功・1 件失敗、試験の修正後 4 件成功 | 失敗は試験側の想定の誤り (下記) |
| 3 | `npm run test:docker` (#75 の取り込み前) | exit 0、20 files、101 passed / 1 skipped / 1 todo | |
| 4 | origin/main (#75) を merge し、`scripts/build-image.sh` | exit 0 | runner `sha256:8c0441ace68162c572f9a650ba422da2a2e86c5f37a40aa7a5028db30e7a27ec` |
| 5 | `npm run test:docker` (merge 後の 1 回目) | exit 1、18 files 成功・2 files 失敗、99 passed / 2 failed | follow-up の停止の試験 (message の想定) と `limits.test.ts` の OOM の試験 (120 秒の timeout)。下記 |
| 6 | 上の 2 ファイルだけを再実行 (試験の修正後) | exit 0、2 files、10 passed | |
| 7 | `npm run test:docker` (merge 後の最終) | exit 0、20 files、101 passed / 1 skipped / 1 todo | |
| 8 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 通過 / 72 files 1384 passed / 9 files 68 passed | merge 後 |

## 追加した docker 試験

- `tests/docker/fixtures/follow-up-claude/`: claude CLI の代役。finding `review-1` が1つの follow-up を想定する。
  プロンプトに `AIDD_TEST_NO_CHANGES` があれば commit せずに rejected を返す (`no_changes`)。それ以外は phase ごとに空の commit を作り、
  直前の commit を evidence にして fixed を返す。モデルには接続しない
- `tests/docker/follow-up.test.ts`: ローカルの bare remote に PR の branch (commit 1つ) を作り、`prepareBaseBundle` に
  `baseBranch` = PR の branch、`expectedSha` = その先頭を渡して準備し、`kind: "follow_up"` の request を staged runner で流す。
  停止の試験は `tests/docker/fixtures/slow-claude` を使う

## 試験で見えたこと

- 停止の試験は、最初は `collect` が例外になると想定していた。実際は、agent の container が消えると runner は結果を
  `failed` (`runner_stage_failed`) にして返す。緊急停止で run を blocked にするのは controller の側で、runner の結果は使われない。
  試験はこの振る舞いに合わせ、確かめる中身 (push されないこと、ラベル付きの資源が残らないこと) は変えていない
- 同じ試験の message は、container を消した時点によって「vanished during the agent stage」と
  「Failed to inspect the agent stage state」のどちらにもなった。message の文言は確かめないことにした
- `limits.test.ts` の「memory hog を OOMKilled で止める」は、merge 後の 1 回目の全体実行で 120 秒の timeout に当たった。
  単独の再実行と最終の全体実行では通った。この PR は stage container の資源の上限を変えていない。
  ホストの負荷による一時的な失敗と見ている (原因は未確認)

## 未確認

- 実 GitHub で、信頼できる作者の「変更を求める」review が polling で拾われ、返信・`aidd:running` ラベル・上限とコンフリクトのコメントが
  期待どおりに付くこと (adapter と e2e は偽の transport で確かめている)
- 実 GitHub の ruleset の下で、runner token による既存の PR の branch への fast-forward push が通ること
- 実モデルが review の指摘を読んで、妥当な修正と dispositions を返せること (この試験の stub は固定の応答)
- follow-up run はリスク判定 (#24) を行わない。PR の判定は Issue の run のものが残る (README・設計書に記載)
