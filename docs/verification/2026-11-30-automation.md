# 実 Docker 試験の記録: automation (schedule と base の CI 失敗からの起動) (2026-11-30)

## 位置づけ

この文書は、Issue #27「起動: schedule と main の CI 失敗をきっかけにした automation」の実装 (PR #78) について、
**実行した手順・結果・試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-knowledge-proposals.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `a94b781`) の上で実行し、exit 0。22 ファイルすべて成功。
  全体の要約は 109 件成功・1 件 skipped・1 件 todo (計 111 件)、所要 275 秒。既存の docker 試験の修正は不要だった。
  既知の不安定な試験 (`limits.test.ts` の OOM timeout、emergency-stop-cli の "returns as soon as…") も今回は1回で通った。
- 追加した `tests/docker/preflight.test.ts` で、automation の preflight の container について実コンテナで次を確かめた。
  - base の固定コピー (host で作った bundle) から checkout した作業ツリーの上でコマンドが動く (`README.md` の中身が base と一致)
  - 名前解決 (`github.com`) も外への TCP 接続 (`1.1.1.1:443`) もできない (`--network none`)
  - host の環境変数に置いた偽の秘密 (`AIDD_PREFLIGHT_HOST_SECRET`) が container の環境に入らない
  - root への書き込みができない (read-only root)。uid は 10001
  - 残した HostConfig が `NetworkMode: none`・`ReadonlyRootfs: true`・`CapDrop: ["ALL"]`・`PidsLimit: 128` (試験で与えた値)
  - 0 以外の終了コード (3) と stderr の末尾をそのまま返す
  - 実行中の container を `docker rm -f` で消す (緊急停止と同じ操作) と preflight は 0 以外で終わり、fire の run label の付いた
    container・volume・network が残らない (cleanup 後に label で数えて 0)
- 試験の network の検査が空振りでないことを、同じ runner image を network ありで起動して確かめた: 同じ2つの probe は
  `dns_probe_exit=1`・`tcp_probe_exit=1` (つまり「通信できた」を検出する)。
- 全体の実行の後、`dev.aidd-autopilot.run-id` label の付いた container・volume・network は 0 件だった。
- automation の判定・fire の worker・停止・解除・予算の予約・dry-run は、単体試験と e2e (`tests/e2e/automation.test.ts`、本番の tick を通す)
  で確かめた。docker 試験では fire の worker を本物の container で端から端まで (tick → preflight → Issue の作成) は流していない。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:985a59ffa4553dbfe2cdd158661d96f3ad80ae90a9f3f2629170b29524e660a6` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 (proxy は変更なし) |
| 試験したコード | `a94b781` (branch `feat/automation`、origin/main `8e1b48c` = PR #75・#76・#77 のマージ後を取り込み) | `git log` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 通過 / 87 files 1626 passed / 11 files 77 passed | origin/main のマージ後 |
| 2 | `scripts/build-image.sh` | exit 0 | runner と proxy を作り直した。`AP_CONTROLLER_CONFIG` は付けていない (config は変えていない) |
| 3 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest run --workspace vitest.workspace.ts --project docker --no-file-parallelism tests/docker/preflight.test.ts` | 3 件成功 | 単独実行 |
| 4 | runner image を network ありで起動し、試験と同じ2つの probe を実行 | `dns_probe_exit=1`、`tcp_probe_exit=1` | probe が通信を検出できることの確認 |
| 5 | `npm run test:docker` | exit 0、22 files、109 passed / 1 skipped / 1 todo | 全体、所要 275 秒 |
| 6 | `docker ps -aq` / `docker volume ls -q` / `docker network ls -q` を run label で絞る | 0 / 0 / 0 | 全体の実行の後 |

## 追加した docker 試験

- `tests/docker/preflight.test.ts` (`DockerPreflightRunner` を実 Docker で動かす。`prepareBaseBundle` で fixture の bare remote から固定コピーを作る)
  - 「runs on the base commit with no network, no secret, a read-only root, and the stage limits」: 上の結論の確認項目を
    preflight のコマンドとして並べ、全部が 0 で終わること、HostConfig の記録を確かめる
  - 「reports a non-zero exit」: `exit 3` と stderr の末尾
  - 「ends when its container is removed, as a stop does, and leaves no labeled resource」: 実行中に container を消す
  - 各試験の後に `cleanup` (label で消す) を呼び、label で数えて 0 であることを確かめる

## 未確認

- 実 GitHub: App の `GET /app` の slug、controller の token での Issue の作成とラベル (`aidd:run`・`aidd:automation`)、
  bot の作者の判定、Actions の workflow run と job の一覧の応答の形。adapter は偽の transport でだけ試験した
- 本番の GitHub App に Actions: Read を足して installation で承認した後の token の発行 (承認前は HTTP 422 になり、
  エラーが要求した権限と承認の手順を示すことは単体試験で確かめた)
- fire の worker を本物の container と本物の GitHub で端から端まで流すこと (tick → preflight → Issue → dispatch → PR)。
  e2e は偽の GitHub と偽の preflight で同じ経路を流した
- launchd の下での長時間の schedule (予定時刻の catch-up、`stale_slot`) の挙動。判定は単体試験と e2e で時刻を動かして確かめた
- 実モデルが automation の Issue をどう処理するか (人の Issue と同じ経路なので、新しい挙動は無い想定)
