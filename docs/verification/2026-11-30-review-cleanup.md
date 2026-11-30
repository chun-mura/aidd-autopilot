# 実 Docker 試験の記録: レビュー残りの一括修正 (2026-11-30)

## 位置づけ

この文書は、PR #80 (本日のレビューで残った8件の修正) のうち、runner と docker 試験に触れる2件について、
**実行した手順・結果・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-review-risk.md` と同じ形式で、同じ OrbStack 環境で実行した。

- ingest の報告に `risk_path_matches` が無いとき、runner の親は `result.json` にも書かない (それまでは `[]` と読んでいた)
- `tests/docker/limits.test.ts` の OOM 試験の負荷を、node から `dd` 1回の大きな read に替えた

## 結論

- `npm run test:docker` を commit `2ffb9cf` (8件の修正すべてを含む) の上で実行し、exit 0。
  22 ファイルすべて成功、109 件成功・1 件 skipped・1 件 todo (計 111 件)。所要 321.9 秒。
- `tests/docker/limits.test.ts` を単独で3回続けて実行し、3回とも6件成功。OOM 試験の所要は 253 ms / 266 ms / 294 ms。
  全体実行の中でも limits.test.ts は 2.2 秒で終わった。node 版の OOM 試験は、それまでの全体実行で 120 秒の timeout に
  当たることがあった (`2026-11-30-review-risk.md` の「試験で見えたこと」)。
- 同じ dd を手で1回実行すると `OOMKilled=true`・exit 137、StartedAt → FinishedAt は約 77 ms。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:d2fd31969b1ca15a46b2beeb001577bc6d9fbdc8e09737e03340570d42e6c8e4` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `2ffb9cf` (branch `chore/review-cleanup`、origin/main `8472291` から分岐) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` | exit 0 | 上の表の digest |
| 2 | `npm run test:docker` | **exit 0、22 files、109 passed / 1 skipped / 1 todo** | 321.9 秒 |
| 3 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest run --workspace vitest.workspace.ts --project docker --no-file-parallelism tests/docker/limits.test.ts` を3回 | 3回とも 6 passed | 全体 2.54 s / 2.73 s / 2.58 s |
| 4 | 同じコマンドを `--reporter=json` で3回、OOM 試験の duration を読む | 253 ms / 266 ms / 294 ms | 3回とも passed |
| 5 | `docker run --memory 64m --memory-swap 64m --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint dd <runner> if=/dev/zero of=/dev/null bs=256M count=1` | exit 137、`OOMKilled=true` | StartedAt → FinishedAt 約 77 ms。実行後にコンテナを削除 |
| 6 | 実行後の `docker ps -a --filter label=aidd-autopilot.run-id` | 0 件 | 試験のコンテナは残っていない |

## node から dd に替えた理由

node は 64 MiB のうち数十 MiB を自分の file-backed ページ (node のバイナリなど) で使う。swap の無い上限の近くでは、
カーネルはこれらを追い出しては読み直すことで回収が進んでいるとみなし、OOM kill を遅らせうる。全体の Docker 実行で
I/O が混むとこれが長引く、と見ている。dd は 256 MiB の匿名バッファを1回の read で埋めるので、その syscall の中で上限を超える。
3回の単独実行と全体実行で所要は 300 ms 未満にそろった。ただし、node 版が遅れた原因そのもの (thrashing) はカーネルの
統計で確かめてはいない。

## 未確認

- node 版の OOM が遅れた原因 (file-backed ページの thrashing) は推定で、`memory.stat` などで確かめていない。
- 単独3回と全体1回の結果であり、ばらつきの統計は取っていない。
- この記録の後に足したのは controller の停止のテスト (`afterPass` の test seam と、tick lock が空いているときの試験) だけで、
  stage container・egress・credential には触れていないため、test:docker は取り直していない。
