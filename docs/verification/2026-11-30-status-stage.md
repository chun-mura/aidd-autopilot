# 実 Docker 試験の記録: status に実行中の run の stage を出す (2026-11-30)

## 位置づけ

この文書は、Issue #79「可観測性: status に実行中の run の stage と経過時間を出す」の実装 (PR #83) について、
**実行した手順・結果・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-split-proposals.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `51094d1`、PR #82 のマージ後の origin/main `4fd8b77` を取り込み済み) の上で実行し、exit 0。
  22 ファイルすべて成功。全体の要約は 109 件成功・1 件 skipped・1 件 todo (計 111 件)。既存の docker 試験の修正は不要だった。
- staged runner の変更 (各 stage コンテナを起動する直前に、run の workspace 直下の `progress.json` を置き換える) は、
  `tests/docker/staged-run.test.ts` に足した確認で実 Docker の上で確かめた。
  - 実 run の後、workspace の `progress.json` が最後に起動した stage `publish` を記録している
  - `progress.json` が artifact ディレクトリには入らない (検証済みの artifact の集合が変わらない)
- 試験の後、run のラベルが付いたコンテナ・volume・network は 0 件だった。
- 実際に動いている run を相手にした `controller status` の目視は行っていない (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:39a37d459adaca171ba4552f4c9ba1cd60fc78723a246da465d323490e26e60e` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `51094d1` (branch `feat/status-stage-progress`。`23e8666` に origin/main `4fd8b77` をマージしたもの) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` | exit 0 | runner と proxy を作り直した |
| 2 | `npm run test:docker` | exit 0、22 files、109 passed / 1 skipped / 1 todo | 全体。`staged-run.test.ts` の2件を含む |
| 3 | `docker ps -aq` / `docker volume ls -q` / `docker network ls -q` (いずれも `--filter label=dev.aidd-autopilot.run-id`) | 0 / 0 / 0 | 試験の後に残った run の資源 |

## 確かめたこと / 確かめていないこと

確かめたこと:

- 本物の Docker と staged runner の上で、親プロセスが stage ごとに `progress.json` を書き、最後の値が `publish` になること
- `progress.json` が artifact ディレクトリの外にあり、`verifyRunArtifactDirectory` を通る結果が変わらないこと
- 既存の境界試験 (隔離・egress・ingest・publish・停止・資源の後始末) が変更後も通ること

単体試験と e2e で確かめたこと (Docker なし):

- 各 stage コンテナを起動する時点で、`progress.json` がその stage になっていること (`packages/platform-docker/test/staged-runner.test.ts`)
- 書き込みに失敗しても run の結果が変わらず、警告に host のパスが入らないこと
- `controller status` と `status --json` が、正しいファイルなら stage と経過、無い・壊れたファイルなら「不明」(`null`) を出すこと (`apps/controller/test/main.test.ts`)
- symlink・ディレクトリ・サイズ超過・未知のキー・phase 名を読まないこと (`packages/platform-docker/test/run-progress.test.ts`)
- prune で workspace と一緒に消えること (`apps/controller/test/prune.test.ts`)

## 未確認

- 実際に動いている run (実モデル・実 GitHub) に対して `controller status` を実行し、stage が進むのを目で見ること
- launchd で常駐する worker と、別のプロセスの `status` を同時に動かしたときの読み書きの競合 (書き込みは rename による置き換えなので、
  設計上は書きかけを読まない。実機の並行実行では確かめていない)
