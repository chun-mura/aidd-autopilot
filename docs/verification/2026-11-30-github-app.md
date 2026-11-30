# 実 Docker 試験の記録: GitHub App 化 (2026-11-30)

## 位置づけ

この文書は、Issue #19「PAT 2本の運用を GitHub App に置き換える」の実装 (PR #63) について、**実行した手順・結果・
試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-egress-denial-log.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `0e5cd7a`) の上で実行し、exit 0。17 ファイルすべて成功。
  全体の要約は 91 件成功・1 件 skipped・1 件 todo (計 93 件)。docker 試験の修正は不要だった (rebase の衝突解消だけ)。
- 資格情報の受け渡しを変えたので、次を実 Docker で確かめた (詳細は「資格情報の試験で確かめたこと」)。
  - publish stage には、run ごとに発行された runner token だけが stdin で渡る。docker の引数・環境変数・成果物・記録に、
    runner token と model token が現れない
  - publish の直前に発行された token の期限が publish stage の上限に足りなければ、publish stage は起動せず、
    run は `failed` の結果になる。push はされず、別の credential には切り替えない
  - remote が push を拒否しても fall back しない
- 実 GitHub での確認 (App の作成・install、token の範囲、ruleset の `bypass_actors` の可視性) は、この記録の範囲外で未確認。
  所有者が App を作った後に行う (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500, commit bf842321f95fc3ca7cda3227bf0cd41cb188c471) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:5a7494022b5629fa0013292e91a50a2750221de01c181a1087c10ee44a9a8276` | `scripts/build-image.sh` の出力 (`aidd-autopilot-runner:latest` と `:sha256-...` タグ) |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 (`aidd-autopilot-proxy:latest` と `:sha256-...` タグ) |
| 試験したコード | `0e5cd7a` (branch `feat/github-app`、起点 `042a007` = origin/main、PR #62・#69 のマージ後) | `git rev-parse HEAD` |

変更の commit: `9ca0ab8` (GitHub App 化)、`83c52b5` (鍵の遅延読み込み・runner token の失効・レビュー修正)、
`0e5cd7a` (deps-setup の docker 試験の option 名)。

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `git rebase origin/main` | 成功 | `staged-runner.ts` は、#62 の拒否記録 (`stageLogs`、failed の結果化、HOST_PATH の置換) と、この変更 (run ごとの `secrets`、publish 直前の発行、publish 後の失効) を両方残して解消した。`ops-revoke.test.ts` は failed の結果を assert する #62 の形に合わせた |
| 2 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 成功 | `npm test` 55 files / 951 tests、`npm run test:e2e` 7 files / 61 tests |
| 3 | `scripts/build-image.sh` | exit 0 | runner `sha256:5a749402...`、proxy `sha256:2324eaab...` |
| 4 | `npm run test:docker` | **exit 0。17 files passed。Tests 91 passed / 1 skipped / 1 todo (93)** | `--no-file-parallelism`。所要 217 秒 |
| 5 | `docker ps -aq --filter label=dev.aidd-autopilot.run-id` | 0 件 | 試験後に run の label が付いたコンテナは残っていない |

## 資格情報の試験で確かめたこと

docker 試験は GitHub に接続しない。runner token は架空の値 (`fakeSecret()`) を返す `runnerGitHubCredential` で与え、
`revokeRunnerGitHubCredential` は何もしない関数にした。App の JWT 署名・installation token の発行・範囲の検査・失効は
ユニット試験 (`packages/adapter-github/test/github-app.test.ts`、fetch を差し替え) で確かめている。

| 試験ファイル | 確かめたこと | 結果 |
|---|---|---|
| `publish.test.ts` | publish stage の stdin に runner token だけがあり、記録した docker 呼び出しの引数・出力と成果物に token が無い。main・tag・別 branch・force を拒否し、要求された branch だけを push する | 成功 (10 件) |
| `host-exposure.test.ts`、`staged-run.test.ts` | model token は agent stage、runner token は publish stage にだけ stdin で渡る。引数・環境変数に現れない | 成功 |
| `ops-revoke.test.ts` | (1) 発行された token の期限が publish stage の上限 + 60 秒に足りない: publish stage を起動せず、結果は `failed` (`runner_stage_failed`)、メッセージは `expires before the publish stage` を含み token を含まない。remote に branch は無い。label の付いた資源は 0。(2) remote が push を拒否: `Publish stage failed` の `failed` 結果、fall back しない | 成功 (2 件) |
| `boundary-*`、`egress-denial-log.test.ts`、`deps-setup.test.ts` ほか | 既存の境界試験が、新しい option (`runnerGitHubCredential`、`revokeRunnerGitHubCredential`) でも変わらず通る | 成功 |

controller の資格情報 (App の秘密鍵と controller の installation token) は `StagedDockerRunner` の option に存在しないため、
どの stage にも渡る経路がない。

## 最終結果

| 試験ファイル | 出力された結果 |
|---|---|
| `boundary-injection.test.ts` | 21 件、うち 1 件 skipped (`[未確認]` の実モデル試験) |
| `network.test.ts` | 9 件、うち 1 件 skipped |
| `publish.test.ts` | 10 件、成功 |
| `ingest.test.ts` | 14 件、成功 |
| `boundary-recovery.test.ts` (5)、`boundary-isolation.test.ts` (2)、`host-exposure.test.ts` (4)、`ops-stop-two-process.test.ts` (2)、`ops-stop.test.ts` (1)、`staged-run.test.ts` (1)、`deps-setup.test.ts` (2)、`ops-verify-images.test.ts` (5)、`ops-revoke.test.ts` (2)、`concurrency.test.ts` (4)、`limits.test.ts` (6)、`lifecycle.test.ts` (4)、`egress-denial-log.test.ts` (1) | 成功 |

全体の要約行は `Tests 91 passed | 1 skipped | 1 todo (93)`、`Test Files 17 passed (17)`。

## 未確認

- **実 GitHub での確認** (所有者が App を作った後): App の権限 (Issues RW、Pull requests RW、Contents RW、Administration RW、
  Metadata R) での installation token の発行、tick から PR 作成まで PAT なしで通ること、runner token で別の repository・
  base branch・`.github/workflows/` へ push できないこと、Administration write の token で ruleset の `bypass_actors` が
  返ること、`DELETE /installation/token` による失効。手順は PR #63 の「残り」。
- org / enterprise から継承した ruleset の `bypass_actors` が、Organization の Administration なしで見えるかどうか。
- skipped 1 件と todo 1 件は既存のもので、この変更とは関係しない (前回の記録と同じ)。
