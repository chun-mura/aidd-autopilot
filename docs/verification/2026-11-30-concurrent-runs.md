# 実 Docker 試験の記録: 同時実行数 max_concurrent_runs (2026-11-30)

## 位置づけ

この文書は、Issue #25「処理量: 同時実行数を設定できるようにする」の実装 (PR #66) の記録である。
実行した手順、結果、試験で見えたこと、未確認の項目を残す開発側の証拠材料であり、適合の判定ではない。
`docs/verification/2026-11-30-github-app.md` と同じ形式・同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `38ecbfb`) の上で実行し、exit 0 で終わった。
  - 18 ファイルすべて成功した。全体の要約は 93 件成功・1 件 skipped・1 件 todo (計 95 件)。
  - docker 試験の修正は不要だった。rebase の衝突解消と、GitHub App 化 (#63) に合わせた試験 fixture の修正だけで済んだ。
- Issue #25 の完了条件を実 Docker で確かめた (詳細は「同時実行の試験で確かめたこと」)。
  - `max_concurrent_runs: 2` で、1回の production tick が 2 件の Issue を dispatch した。2 件の run は同時に agent stage にいて、両方とも PR まで進んだ。
  - 2 件が動いている間に `controller stop` を実行すると、両方が blocked になった。label の付いた資源は 0 で、push も PR も無かった。
- 既存の緊急停止の試験 (`ops-stop`・`ops-stop-two-process`) も、新しい tick と run lock の形で成功した。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500, commit bf842321f95fc3ca7cda3227bf0cd41cb188c471) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:19de4459352321bebed5d9c3b0552b386038bde3f321afb2857dce1f3bb8656e` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `38ecbfb` (branch `feat/concurrent-runs`、起点 `0a6e8a0` = origin/main、PR #62・#69・#63 のマージ後) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `git rebase origin/main` | 成功 | `dispatch-gates.ts` は、#63 の App 鍵の検査と、この変更の `host_capacity` ゲートを両方残した。`gatedTick` はこの変更の形 (worker への引き継ぎ) にした |
| 2 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 成功 | `npm test` は 59 files / 995 tests、`npm run test:e2e` は 8 files / 63 tests |
| 3 | `scripts/build-image.sh` | exit 0 | runner `sha256:19de4459...`、proxy `sha256:2324eaab...` |
| 4 | `vitest --project docker tests/docker/concurrent-runs.test.ts` | 2 件成功 | 先に新しい試験だけを単独で実行した (15 秒) |
| 5 | `npm run test:docker` | **exit 0。18 files passed。Tests 93 passed / 1 skipped / 1 todo (95)** | `--no-file-parallelism`。所要 237 秒 |
| 6 | `docker ps -aq --filter label=dev.aidd-autopilot.run-id` | 0 件 | 試験の後、run の label が付いたコンテナは残っていない |

## 同時実行の試験で確かめたこと

`tests/docker/concurrent-runs.test.ts` は production の tick (`runCli(["tick"])`) を使う。この経路では tick lock、緊急停止、
release 設定、container runtime、image pin、資源の検査 (`docker info` を実際に読む)、workspace、ruleset (stub) の
ゲートをすべて通る。worker は同じプロセスの中で動くが、tick が終わった後も動き続ける。tick は、worker が run lock を
取るまでしか待たない。これは detach した worker と同じ待ち方である。runner は実際の `StagedDockerRunner` を使い、
stub の claude を動かす。

| 試験 | 確かめたこと | 結果 |
|---|---|---|
| runs two Issues at the same time and publishes both | (1) 1回の tick が 2 件の Issue を dispatch し、tick は 2 件が in-flight のまま exit 0 で返る。(2) 2 つの run の agent stage のコンテナが同時に存在する (`stageContainers(runId, "agent")` がどちらも 1)。(3) 両方 `succeeded` になり、runner の cleanup も済む。label の付いた資源は run ごとに 0。branch はそれぞれ remote に push され、PR は run ごとに 1 件作られる | 成功 (6.9 秒) |
| blocks both in-flight runs on an emergency stop and leaves no labeled resource | slow-claude で 2 件が agent stage にいる間に `controller stop` を実行した。(1) stop は exit 0 で、`pending_runs` は空。(2) 両方の run が `blocked` になり、`runner_cleanup_completed: true`。(3) どちらの Issue にも `Emergency stop: <理由>` の block が付き、PR は 0 件、remote に branch は無い。(4) label の付いた資源は run ごとに 0 | 成功 (6.0 秒) |
| `ops-stop-two-process.test.ts` | 別プロセスの tick (inline worker で run lock を持つ) を止める。stop はその run の lock を取れないので、コンテナを消して worker が締めるのを待ち、`marker_read_under_lock: true`・`pending_runs: []` で返る | 成功 (2 件) |
| `ops-stop.test.ts` | 同一プロセスの run を止めた後、tick は dispatch を拒否し、resume は資源が無くなってから成功する | 成功 |

## Issue #25 の完了条件との対応

| 完了条件 | 根拠 |
|---|---|
| `max_concurrent_runs: 2` で、2 件の Issue が同時に処理される | 上の 1 件目の試験 (実 Docker)、`tests/e2e/concurrent-runs.test.ts` |
| 同じ Issue が二重に dispatch されないことを試験で確かめる | `packages/core/test/dispatch.test.ts` (ラベルの変更が失敗しても二重にならない、1回の呼び出しの中でも二重にならない)、`apps/controller/test/concurrent-runs.test.ts` (3 つの tick を同時に走らせても RunRecord は 1 つ) |
| 緊急停止で、並列の全 run が blocked になり、labeled resource が残らない | 上の 2 件目の試験 (実 Docker) |
| `npm test` / `npm run typecheck` / `npm run test:e2e` が通り、`npm run test:docker` の記録がある | この文書 |

## 最終結果

| 試験ファイル | 出力された結果 |
|---|---|
| `boundary-injection.test.ts` | 21 件、うち 1 件 skipped (`[未確認]` の実モデル試験) |
| `network.test.ts` | 9 件、うち 1 件 skipped |
| `concurrent-runs.test.ts` | 2 件、成功 (この変更で追加) |
| `publish.test.ts` (10)、`ingest.test.ts` (14)、`boundary-recovery.test.ts` (5)、`boundary-isolation.test.ts` (2)、`host-exposure.test.ts` (4)、`ops-stop-two-process.test.ts` (2)、`ops-stop.test.ts` (1)、`staged-run.test.ts` (1)、`deps-setup.test.ts` (2)、`ops-verify-images.test.ts` (5)、`ops-revoke.test.ts` (2)、`concurrency.test.ts` (4)、`limits.test.ts` (6)、`lifecycle.test.ts` (4)、`egress-denial-log.test.ts` (1) | 成功 |

全体の要約行は `Tests 93 passed | 1 skipped | 1 todo (95)`、`Test Files 18 passed (18)`。

## 未確認

- **detach した worker プロセスを使う本番の経路** (`controller tick` が `run-worker` を spawn する) は、実 Docker では試していない。
  docker 試験は worker を同じプロセスの中で動かすため。確かめたのは次の 2 点だけである。
  - bundle (`dist/main.js`) から detach した `run-worker` を起動し、IPC で `ready` が返ること (手元)
  - spawn の handshake・異常終了・タイムアウトのユニット試験 (`apps/controller/test/concurrent-runs.test.ts`)
- launchd の `AbandonProcessGroup` と systemd の `KillMode=process` で、tick が終わっても worker が残ることは未確認。
  実機の scheduler 上で確かめる必要がある。
- 資源の検査は、この環境の `docker info` (十分な CPU とメモリ) で通ることだけを確かめた。拒否の側はユニット試験で確かめた。
- skipped 1 件と todo 1 件は既存のもので、この変更とは関係しない (前回の記録と同じ)。
