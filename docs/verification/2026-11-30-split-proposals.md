# 実 Docker 試験の記録: 大きな Issue の分割提案 (2026-11-30)

## 位置づけ

この文書は、Issue #26「大きな Issue で実装に入らず分割を促す」の実装 (PR #67) について、**実行した手順・結果・
試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-github-app.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `3db0763`) の上で実行し、exit 0。18 ファイルすべて成功。
  全体の要約は 96 件成功・1 件 skipped・1 件 todo (計 98 件)。既存の docker 試験の修正は不要だった
  (rebase に伴い、試験の fake に `markSplitProposed` と `splitMessages` を足しただけ)。
- この変更で runner・ingest・staged runner の publish の条件を変えたので、次の docker 試験を足して実 Docker で確かめた。
  - `split_proposed` の run が seed・agent・ingest・publish を通り、remote に push された branch の base からの差分が
    設計書の新規追加1件 (`A docs/design/split.md`) だけになる (`tests/docker/staged-run.test.ts`)
  - ingest のコンテナ (network なし、読み取り専用の入力) が、設計書だけを足す `split_proposed` の branch を受理し、
    コードの commit を `git replace` で設計書だけに見せかけた branch を `split-not-design-only` で拒否する
    (`tests/docker/ingest.test.ts`)
- 実モデルでの分割の判定 (design-review が `split_needed` を正しく返すか) と、実 GitHub での PR・コメント・ラベルは未確認 (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:86345b278b1720963fd95df76d85bdaf5e70df45850bed6cc724c9ca195c4cdf` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `3db0763` (branch `feat/split-large-issues`、起点 `5088c70` = origin/main、PR #62・#63・#66・#69 のマージ後) | `git rev-parse HEAD` |

試験の後、PR #70・#71 のマージ後の origin/main (`02ef4e8`) へ rebase した。この2つは `packages/runner`・`packages/platform-docker`・
`packages/workflow-aidd`・`image`・`tests/docker` を変えていない (`git diff --stat 5088c70 02ef4e8 -- <それらのパス>` が空) ので、
docker 試験は再実行していない。rebase 後に typecheck・`npm test` (62 files / 1096 passed)・`npm run test:e2e` (8 files / 64 passed) は通過した。

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` | exit 0 | runner と proxy を作り直した |
| 2 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest --workspace vitest.workspace.ts --project docker --no-file-parallelism run tests/docker/staged-run.test.ts tests/docker/ingest.test.ts` | 18 件成功 | 追加した3件を先に単独で確かめた |
| 3 | `npm run test:docker` | exit 0、18 files、96 passed / 1 skipped / 1 todo | 全体 |
| 4 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 通過 / 60 files 1056 passed / 8 files 64 passed | rebase 後 |

## 追加した docker 試験

- `tests/docker/fixtures/fake-claude-split/`: claude CLI の代役。各 phase で同じ設計書 `docs/design/split.md` を commit し
  (初回だけ新規追加、以降は空の commit)、triage (`size: L`)・design-generate・design-review (`critical: false`、
  `split_needed: true`) を満たす JSON を返す。モデルには接続しない
- `staged-run.test.ts`「publishes the design-only branch of a split proposal through ingest and the publish stage」:
  結果が `split_proposed` (`split_trigger: review`、`doc_path: docs/design/split.md`) になり、local の bare remote に push された
  branch の差分が設計書1件だけであること
- `ingest.test.ts` の2件: 設計書だけの branch の受理と、`git replace` で偽装した branch の拒否

## 試験で見えたこと

- workflow のコンテナ内の検査 (`--no-replace-objects`) と ingest の検査はどちらも `AIDD_RUNNER_BASE_SHA` / `--base` の
  固定 commit を基準にし、置き換え ref を無視する。ingest の scratch リポジトリには bundle の branch ref だけが入るので、
  `refs/replace` はそもそも届かない (偽装の試験は、作る側のリポジトリに置き換えがあっても bundle が実際の commit を運ぶことを確かめている)
- `split_proposed` は #66 の dispatch・advance・引き継ぎ、緊急停止と resume の未完了の判定で終端として扱われる
  (これらは進行中の state を列挙して判定している)。controller status と run report も終端として数える

## 未確認

- 実モデルで design-review が `split_needed` を目安どおりに返すか (sandbox リポジトリで L の Issue を流す)
- 実 GitHub での設計書 PR の作成・固定文のコメント・`aidd:split-proposed` ラベルの付与と、`listQueued` からの除外
