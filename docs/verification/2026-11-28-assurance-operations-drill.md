# 運用試験の記録 (2026-11-28)

対象ブランチ: `feat/assurance-emergency-stop` (main を取り込んだ後の HEAD)。
この記録は、controller の運用コマンド (`stop` / `resume` / `verify-images` / `prune`) と、
その実 Docker 試験の結果を残す。試験に使った秘密はすべて架空であり、実モデルと実 GitHub
credential は使っていない。

## 1. 運用コマンド

| コマンド | 役割 | 主な安全条件 |
|---|---|---|
| `bin/aidd-autopilot controller stop --reason "<理由>"` | 緊急停止。`emergency-stop.json` (一意な `id` つき) を先に書き、未完了 run を理由つきで `blocked` にする | tick lock を待たない。停止 marker は停止ごとの `id` で待ち時間の各回と lock の中で書き直すため、resume に消されても戻る。marker を書けなくても container 削除と finalize は続け、書込み失敗を出力して終了コード1。tick が持っていれば run の labeled container を `docker rm -f` で消す (冪等、lock 不要)。stage 起動の前と publish の前に停止 marker を確かめ、停止中は次の stage を起動しない。tick が lock を離せば stop が lock を取って残りを finalize する。待ち時間 (30秒) を超えたら未完了 run を `pending_runs` に出して終了コード1。停止中は tick / dry-run が dispatch を拒否する |
| `bin/aidd-autopilot controller resume` | 停止の解除 | 未完了 run と labeled Docker resource が残っていれば拒否する。tick lock を取る。marker を一意な名前に rename してから、検査したのと同じ内容か確かめる。違えば戻して拒否する |
| `bin/aidd-autopilot controller verify-images` | runner / proxy image が存在し、固定した digest と一致するかを確かめる | 不一致・不在は非0終了。dispatch (`tick` / `dry-run`) も同じ検査を container 起動前に行い、失敗なら拒否する |
| `bin/aidd-autopilot controller prune --older-than <日数> [--dry-run]` | 終了済み run の全 execution (retry 含む) の artifact / workspace directory を削除し、最後に RunRecord を削除する | tick lock を取る。未完了 run、停止 marker、読めない RunRecord は残す。記録された path が自分の mode directory の直下でない場合は削除しない。途中で失敗したら RunRecord が残り、次の prune が続きを行う。2回目は何も削除しない |

rollback 手順: `runner_image` / `proxy_image` を以前に固定した digest に戻し、
`controller verify-images` が通ることを確かめる。コードは戻さない。

## 2. controller が書くもの

データディレクトリ (`data_directory`) の下に次を書く。

| 対象 | 場所 | 作る主体 | 権限 |
|---|---|---|---|
| RunRecord (状態、pin: runner image digest、proxy image digest、adapter 版) | `<mode>/runs/<run-id>.json` | `FileRunStore` | ファイル 0600 / ディレクトリ 0700 |
| request | `<mode>/artifacts/<run-id>/request.json` | `FileRunArtifacts` | 0600 / 0700 |
| stage 上限の記録 (`limits.json`) | run の workspace directory 内 | `StagedDockerRunner` | 0600 |
| 隔離された不正 artifact (quarantine) | run の workspace directory 内 | `StagedDockerRunner` (ingest 結果) | 0700 / 0600 |
| 結果 (`result.json`、manifest) | `<mode>/artifacts/<run-id>/` | `StagedDockerRunner` | 0400 |
| 読めない RunRecord の退避先 (`*.unreadable`) | `<mode>/runs/` | `readStatuses` | 0600 |
| emergency-stop marker | `emergency-stop.json` | `writeEmergencyStop` | 0600 |
| tick lock | `tick.lock/` と `*.acquire.lock` | `withProcessLock` | 0700 / 0600 |

`<mode>` は `production` または `shadow`。履歴 (history) を書く経路は現在の controller にはない。
run の終了は RunRecord の状態と `runner_cleanup_completed` で表す。

設定ファイル (`config.json`) は読むだけで、0600 でなければ読まない。

## 3. 権限と秘密の監査

- `apps/controller/test/audit-data.test.ts`: 実際の writer (`FileRunStore`、`FileRunArtifacts`、
  stop marker、tick lock) と運用コマンド (`stop`、`resume`、`prune`) を通した後、データディレクトリ
  全体を歩く。ディレクトリは 0700、ファイルは 0600 でなければ失敗する。架空の秘密 (controller
  PAT、runner PAT、model token) が出力や記録にあれば失敗する。
  結果: 2 テスト合格。
- `tests/docker/ops-stop.test.ts` の末尾で、実 staged run のデータ一式を同じ方法で監査する
  (`expectOwnerOnlyTree`)。
  この監査で、試験の足場が `artifacts` を既定の mode (0755) で作っていることが見つかった。controller
  の動作ではない。足場を 0700 にして修正した。修正後は合格。

## 4. 実 Docker の試験結果

環境:

| 項目 | 値 |
|---|---|
| macOS | 26.7.3 (25G342) |
| Darwin | 25.6.0 |
| OrbStack | 2.2.5 (2020500) |
| Docker | Server 29.8.2 / Client 29.8.2 |
| runner image (digest) | `sha256:7e3f7117e95d2d7fd04b35f890b03003a76bc9121f8438e70dca3abba92681dc` |
| proxy image (digest) | `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140` |

image は `scripts/build-image.sh` で、このブランチの取り込み後の内容からビルドした
(取り込みで `packages/runner/src/ingest.ts` が変わったため)。

個別試験:

| 試験 | テスト数 | 結果 | 内容 |
|---|---|---|---|
| `tests/docker/ops-stop.test.ts` | 1 | 合格 (約7秒) | 実 agent stage の途中で `controller stop`。labeled resource が 0、run は blocked、publish なし、tick は拒否、resume は labeled resource が残る間は拒否、cleanup 後に成功。最後に実データ一式の権限と秘密を監査 |
| `tests/docker/ops-revoke.test.ts` | 2 | 合格 (約11秒) | runner token が publish 前に期限切れ: push せず、別の credential へ切り替えない。remote が拒否: fall back しない |
| `tests/docker/ops-verify-images.test.ts` | 5 | 合格 (約2秒) | ローカルでビルドした image を image ID で pin: 合格。架空の digest (runner / proxy): 拒否。`name@sha256:` で repository digest がない: 拒否。dispatch は架空 digest で controller の作業 (`tick`、`protect`) より前に拒否 |
| `tests/docker/ops-stop-two-process.test.ts` | 2 | 合格 (約9秒) | 2つのプロセス。子は本番の `tick` (`runCli`、tick lock、dispatch gate) で slow-claude を動かし lock を持つ。親が `stop` を実行する。(1) 子の run は push されず、PR も開かず、理由つきで blocked、labeled resource 0。親の stop は lock を取った後に marker を読み直して出力する。(2) stage 起動前に停止 marker があれば publish stage は起動しない (fake-claude、in-process の StagedDockerRunner) |

全件実行 (`npm run test:docker`) の前回までの記録 (並列実行の時代):

| 実行 | 結果 |
|---|---|
| 1回目 | 14 ファイル中 13 合格。`boundary-recovery.test.ts` の「host controller crash mid-run」が失敗 (agent container が180秒で起動せず)。テスト数 85 合格 / 1 失敗 / 1 skipped / 1 todo |
| 2回目 | 14 ファイル中 12 合格。`boundary-recovery.test.ts` の同じテストが再び失敗。`limits.test.ts` は起動時に `all predefined address pools have been fully subnetted` で失敗 |

### 4.1 根本原因: 試験ファイルの並列実行による Docker address pool の枯渇

前回の失敗は、同じ Docker daemon を複数の試験ファイルが同時に使ったことが原因だった。
`npm run test:docker` の中で、vitest のワーカーが同時に 11 個、labeled network が同時に 12 個存在した
(サンプラーの記録、`$HOME/.cache/aidd-test-tmp/run2.samples`)。Docker の既定 address pool は 32 個で、
そのうち 31 個が埋まった。残りの 19 個は他の project の network で、本件では触っていない。pool が尽きると、
network の作成に失敗し、起動待ちの stage が 180 秒で時間切れになる。

`vitest.workspace.ts` の docker project にある `fileParallelism: false` は、vitest 2 では project
単位では効いていなかった (前回の観測による)。このため、試験ファイルは並列に走っていた。

対策: `test:docker` の script に `--no-file-parallelism` を付けて、試験ファイルを1つずつ直列に走らせる。
タイムアウトは延ばしていない。README の試験の節に、ホストの要件 (同時に使う network 数の余裕、
`default-address-pools` の確保) を書いた。

### 4.2 対策後の全件実行 (2回)

対策 (`--no-file-parallelism`) の後、`npm run test:docker` を2回続けて実行した。どちらも全件を完走した。

| 実行 | ファイル | テスト | 結果 | 同時の labeled network 最大 | 同時の labeled container 最大 | 実行後の labeled 残数 |
|---|---|---|---|---|---|---|
| 1回目 | 15 合格 / 15 | 88 合格、1 skipped、1 todo (計 90) | exit 0 (約177秒) | 2 | 7 | network 0 / container 0 / volume 0 |
| 2回目 | 15 合格 / 15 | 88 合格、1 skipped、1 todo (計 90) | exit 0 (約175秒) | 2 | 8 | network 0 / container 0 / volume 0 |

同時の network が 2 を超えないことは、試験ファイルが1つずつ走ったことを示す。2 の内訳は、
`boundary-isolation.test.ts` の中の A と B の2つの run が同時に動くためで、ファイルの並列ではない。
前回の最大は 12 だった。
skip の1件 (`boundary-injection`、`network`) と todo の1件は、これまでどおり既知のもの。

vitest のワーカーの数は、サンプラーの計測で最大 3 (`vitest` を含むプロセス数)。
試験の終了後、vitest のプロセスと、サンプラー (`sample.sh`) は残っていない。

### 4.3 前回の失敗の扱い

`boundary-recovery.test.ts` の host crash テストと `limits.test.ts` の失敗は、上の pool 枯渇で説明できる
(前回は単独実行で合格していた)。両方とも、対策後の2回の全件実行で合格した。

### 4.4 レビュー指摘の修正後 (2026-11-28 後半)

stop / resume の競合と障害時の挙動の修正後に、下記を実行した。

| 項目 | 結果 |
|---|---|
| `npm run typecheck` | 合格 (エラーなし) |
| `npm test` | 38 ファイル、531 テスト合格 (修正前 525、追加 6) |
| `npm run test:e2e` | 2 ファイル、7 テスト合格 |
| docker ops (`tests/docker/ops-*.test.ts`、直列) | 4 ファイル、10 テスト合格 (ops-stop 1、ops-stop-two-process 2、ops-revoke 2、ops-verify-images 5) |
| `npm run test:docker` (全件、直列) | 15 ファイル合格、88 合格 / 1 skipped / 1 todo (計 90)、約176秒 |
| 実行後の labeled 残数 (`dev.aidd-autopilot.run-id`) | container 0 / network 0 / volume 0 |

修正の内容:

- stop の marker 再書込み: 停止の id を固定し、待ち時間の各回と lock の中で同じ id の marker を書き直す。resume が marker を消しても、次の回で戻る。
- resume の削除: marker を退避名に rename し、中身が検査したものと同じときだけ消す。違えば戻して拒否する (`link` で戻すため、その間に書かれた新しい停止は上書きしない)。
- 書込み失敗: marker を書けなくても container 削除と finalize は続ける。失敗を `marker_write_error` と stderr に出し、終了コード1。
- 停止の scan: lock の外の scan は壊れた RunRecord を移動しない (`quarantine: false`)。移動は lock の中の scan だけ。
- PR 作成後の停止: blocked の理由に `pull request <URL> stays open` を含める。

残る窓: resume が marker を外してから、待ち時間の次の再書込みまでの間 (最大 `pollMs`) に tick が lock を取れば dispatch しうる。resume は未完了 run がないときだけ成功するため、停止中の別プロセスの resume という運用上の誤りに限られる。

## 5. 件数

| 種別 | 結果 |
|---|---|
| typecheck | 合格 (エラーなし) |
| typecheck (`npm run typecheck`) | 合格 (エラーなし) |
| unit (`npm test`) | 38 ファイル、531 テスト合格 (4.4 の再実行時点) |
| e2e (`npm run test:e2e`) | 2 ファイル、7 テスト合格 |
| docker (単独の運用試験) | ops-stop 1、ops-stop-two-process 2、ops-revoke 2、ops-verify-images 5 (すべて合格) |
| docker (全件、直列) | 2回とも 15 ファイル合格、88 合格 / 1 skipped / 1 todo。4.4 の修正後にも 1 回合格 |

## 6. 未確認

- 並行する controller プロセスの試験は、2プロセス (tick を持つ子と stop する親) の実 Docker 試験を含む。
  ただし、複数の tick が同時に dispatch する並行の実 Docker 試験はない。
- 実 GitHub token の失効 (#230) は未確認。試験は架空の token と、期限切れ・拒否の模擬だけ。
- 実モデル token のローテーションは未確認。モデル token は起動時に1回だけ渡されるという前提の確認だけ。
- 原因の確認は、サンプラーの計測と、並列を止めた後の2回の全件実行による。vitest 2 の workspace 設定が
  project 単位で効かないことは、公式の仕様を確かめておらず、観測からの推定。
- Docker の既定 address pool の枯渇は、ホスト全体の状態に依存する。他の project の network を整理する方針は
  ホストの管理者の判断で、本件では触っていない。
- stop の「ロック待ち」は、tick が lock を長く保持する場合を2プロセスの実 Docker 試験で確認した
  (stop は container を消して lock を待ち、tick の finalize 後に lock を取る)。
  stop と publish が競合する窓 (marker の確認と publish container の起動の間) は残る。その場合、publish 済みの
  branch が remote に残ることがあり、stop の出力 `runs[].branch` で確かめて削除する runbook にしている。
- 停止中に publish が始まった場合の実 remote の掃除は、試験していない。
- prune の実 Docker 上での試験はなし (単体試験のみ。全 execution の削除と、途中失敗後の再実行は単体試験で確認)。
- L2 (image pin の正規化) は単体試験のみ。実 Docker の image での試験はなし。
- `apps/controller/test/emergency-stop-cli.test.ts` の「tick が lock を持つ間に stop が待つ」試験は、修正後の `npm test` の1回目だけ失敗した。単独の再実行 (12並列) と `npm test` の再実行 3 回では再現せず。原因は未確認。
