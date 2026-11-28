# 運用試験の記録 (2026-11-28)

対象ブランチ: `feat/assurance-emergency-stop` (main を取り込んだ後の HEAD)。
この記録は、controller の運用コマンド (`stop` / `resume` / `verify-images` / `prune`) と、
その実 Docker 試験の結果を残す。試験に使った秘密はすべて架空であり、実モデルと実 GitHub
credential は使っていない。

## 1. 運用コマンド

| コマンド | 役割 | 主な安全条件 |
|---|---|---|
| `bin/aidd-autopilot controller stop --reason "<理由>"` | 緊急停止。`emergency-stop.json` を先に書き、未完了 run を cleanup してから理由つきで `blocked` にする | tick lock を取る (最大30秒待ち、取れなければ理由つきで失敗)。停止中は tick / dry-run が dispatch を拒否する |
| `bin/aidd-autopilot controller resume` | 停止の解除 | 未完了 run と labeled Docker resource が残っていれば拒否する。tick lock を取る |
| `bin/aidd-autopilot controller verify-images` | runner / proxy image が存在し、固定した digest と一致するかを確かめる | 不一致・不在は非0終了。dispatch (`tick` / `dry-run`) も同じ検査を container 起動前に行い、失敗なら拒否する |
| `bin/aidd-autopilot controller prune --older-than <日数> [--dry-run]` | 終了済み run の RunRecord、request / artifact directory、workspace を削除する | tick lock を取る。未完了 run、停止 marker、読めない RunRecord は残す。記録された path が自分の mode directory の直下でない場合は削除しない。2回目は何も削除しない |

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

全件実行 (`npm run test:docker`):

| 実行 | 結果 |
|---|---|
| 1回目 | 14 ファイル中 13 合格。`boundary-recovery.test.ts` の「host controller crash mid-run」が失敗 (agent container が180秒で起動せず)。テスト数 85 合格 / 1 失敗 / 1 skipped / 1 todo |
| 2回目 | 14 ファイル中 12 合格。`boundary-recovery.test.ts` の同じテストが再び失敗。`limits.test.ts` は起動時に `all predefined address pools have been fully subnetted` で失敗 (Docker のネットワーク pool 枯渇。この時点で labeled network は 0) |
| 2件の単独再実行 | `limits.test.ts` と `boundary-recovery.test.ts` の計 11 テストは合格 (2回とも) |

labeled resource の残数: 全件実行の後、コンテナ・volume・network・image のいずれも
`dev.aidd-autopilot.run-id` の label が付いたものは 0。vitest の残存プロセスも 0。

今回の結論: 全件を1回で完走した実行は得られていない。`boundary-recovery` の host crash テストは、
全件実行の中で2回とも失敗し、単独では2回とも合格している。原因は未特定。このテストが使う
`crash-child` は `StagedDockerRunner` を直接呼ぶ経路で、このブランチの変更 (controller の stop /
resume / verify-images / prune、RunRecord の proxy 項目) は通らない。ただし、全件実行中の負荷か
Docker の状態が関係している可能性は残る。

## 5. 件数

| 種別 | 結果 |
|---|---|
| typecheck | 合格 (エラーなし) |
| unit (`npm test`) | 37 ファイル、516 テスト合格 |
| e2e (`npm run test:e2e`) | 2 ファイル、7 テスト合格 |
| docker (単独の運用試験) | ops-stop 1、ops-revoke 2、ops-verify-images 5 (すべて合格) |
| docker (全件) | 上の表のとおり。全件を完走した実行はなし |

## 6. 未確認

- 並行する controller プロセスの試験は、ロック単体 (`withTickLock` の同時実行) と stop / resume の
  ロック待ちの単体試験までで、実 Docker 上での並行実行は未確認。
- 実 GitHub token の失効 (#230) は未確認。試験は架空の token と、期限切れ・拒否の模擬だけ。
- 実モデル token のローテーションは未確認。モデル token は起動時に1回だけ渡されるという前提の確認だけ。
- `boundary-recovery.test.ts` の host crash テストの失敗原因は未特定 (4 節)。
- `limits.test.ts` の pool 枯渇の原因は未特定。Docker のネットワーク数の掃除は、labeled のものだけに限る方針で行い、
  ラベルのない network には触っていない。
- stop の「ロック待ち」(tick が長く保持するとき) の実 Docker での挙動は、単体試験だけで実 Docker では未確認。
- prune の実 Docker 上での試験はなし (単体試験のみ)。
