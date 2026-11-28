# 実 Docker 境界試験の記録 (2026-11-28)

## 位置づけ

この文書は、作業ごとの隔離実行・通信制限・資格情報分離 (`docs/superpowers/specs/2026-11-28-assurance-isolated-runtime-design.md`) の
試験について、**実行した手順と結果、実行できなかった理由**を残す開発側の証拠材料である。
AC-PROC-003・AC-PRIV-001〜007 の適合判定ではない。このリポジトリは証拠を作るだけで、どの主張も「適合」と判定しない。

## 結論 (要約)

**実 Docker の境界試験は、この実行環境では1件も実行できていない。** 合否の件数は無い。

- 実行環境の sandbox が Docker daemon (`~/.orbstack/run/docker.sock`) への接続を拒否した。
  `docker version` は `permission denied while trying to connect to the docker API` で失敗する。
- 接続を通すために sandbox の無効化 (`dangerouslyDisableSandbox`) を2回試みたが、自動承認の確認が
  「hook が入力を書き換えたため確認できない」として止まった。指示どおり再試行せず、以降は Docker を使わない作業に絞った。
- そのため `npm run test:docker` と `scripts/build-image.sh` は**未実行**。runner / proxy image の digest、
  squid・claude CLI の実行時の版、kernel・cgroup・seccomp の値も**未取得**である。

次の作業は、Docker に接続できる環境で `npm run test:docker` を実行し、この文書の「試験結果」表を埋めることである。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 (25G342) | `sw_vers` |
| カーネル | Darwin 25.6.0, arm64 (Apple M3 Pro) | `uname -a` |
| OrbStack | 2.2.5 (2020500, commit bf842321) | `orbctl version` |
| Docker server | 未取得 (socket 接続拒否) | `docker version` |
| Docker の kernel / cgroup / seccomp | 未取得 | `docker info` (未実行) |
| Node.js / npm | v22.23.5 / 11.16.0 | `node -v` `npm -v` |
| runner image の base | `node:22-bookworm@sha256:a25c9934ff6382cd4f08b6bc26c82bf4ea69b1e6f8dabfb2ead457374127c365` | `image/Dockerfile` の FROM |
| claude CLI | 2.1.216 を Dockerfile で指定。image 内の実行時の版は未取得 | `image/Dockerfile` |
| proxy image | 同じ base。squid は apt の bookworm 版。版は未取得 (image 未ビルド) | `image/proxy/Dockerfile` |
| runner / proxy の image digest | 未取得 (未ビルド) | `scripts/build-image.sh` (未実行) |
| git commit | `872bcc6f239ba755b1516e60d0ec38dda4bff3e0` (branch `w5-boundary`) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 |
|---|---|---|
| 1 | `npm ci --cache <TMPDIR>/npm-cache-w5` (registry.npmjs.org を allowed_domains に指定) | 成功 (install script 警告のみ) |
| 2 | `npm run typecheck` | exit 0 |
| 3 | `npm test` (TMPDIR 既定) | exit 1。Test Files 1 failed / 29 passed (30)、Tests 18 failed / 371 passed (389)、Errors 2 |
| 4 | `npm run test:e2e` | exit 0。Test Files 2 passed (2)、Tests 7 passed (7) |
| 5 | `npm run test:docker` | **未実行** (Docker 接続不可) |
| 6 | `scripts/build-image.sh` | **未実行** (Docker 接続不可) |
| 7 | `npx vitest run --workspace vitest.workspace.ts --project docker` (AIDD_DOCKER_TESTS 未設定) | 読み込みのみ。8 files skipped、49 skipped、1 todo。全テストが読み込まれ、構文・import の誤りが無いことだけを確認 |
| 8 | `npx tsc --noEmit --strict --module esnext --moduleResolution bundler --target es2022 --skipLibCheck --types node tests/docker/*.test.ts tests/docker/support/harness.ts` | エラー無し |

### 3. `npm test` の失敗の内訳

18件の失敗はすべて `apps/controller/test/main.test.ts` で、エラーは
`Controller data directory ancestors must not be group/other writable` である。
この実行環境の TMPDIR (`/tmp/claude-501`) は、祖先の `/tmp` が world-writable (sticky) なために起きる環境の問題であり、
製品コードの不具合ではない。今回の変更は製品コードに触れていないため、変更前後で同じ件数である。
TMPDIR を worktree 内に移すと、sandbox が git の hook sample のコピーを拒否し、git を使う試験が別の理由で大量に落ちた (77件)。
そのため既定の TMPDIR で記録した。

## 試験結果 (claim 対応)

`tests/docker/` の試験は実行していない。件数は、読み込みで確認できた試験の数である。

| 主張 ID | 試験ファイル | 試験数 | 結果 | 測定値 |
|---|---|---|---|---|
| AC-PROC-003 | `tests/docker/lifecycle.test.ts` | 4 | **未実行** | 未取得 |
| AC-PRIV-002 | `tests/docker/concurrency.test.ts` | 4 | **未実行** | 未取得 |
| AC-PRIV-003 | `tests/docker/limits.test.ts` | 6 | **未実行** | ENOSPC の書込量・OOM・pids 上限の値は、実行時に `AIDD_W5_MEASUREMENTS` としてログに出す |
| AC-PRIV-001・006 | `tests/docker/host-exposure.test.ts` | 4 | **未実行** | 未取得 |
| AC-PRIV-007 | `tests/docker/publish.test.ts` (ローカル bare remote) | 9 | **未実行** | 未取得 |
| AC-PRIV-004 | `tests/docker/ingest.test.ts` | 13 | **未実行** | 未取得 (`ingest-report.json` の reasons で判定) |
| AC-PRIV-005 | `tests/docker/network.test.ts` | 9 (+ todo 1) | **未実行** | 未取得 |
| 統合 (smoke) | `tests/docker/staged-run.test.ts` | 1 | **未実行** | 未取得 |

AC-PROC-003 の lifecycle 試験は、正常終了・非 0 終了・時間切れ・ホストの異常終了後の reconcile の4つを扱う。
各試験は、停止の前にリソースが存在したことを確認してから teardown し、残数 0 を確認する。

### 未実行のまま、初回実行で失敗しうる箇所

以下は実 Docker で初めて確かめる必要がある。失敗した場合は、試験を弱めず、実装の不具合かどうかを先に切り分ける。

- OrbStack の bind mount で、ホスト側の所有者・mode が uid 10000 の読み取りにどう見えるか (`ingest.test.ts`)。
- `mknod` の結果を bind mount 越しに見せられるか (`ingest.test.ts` の文字デバイス)。
- cgroup v2 のパス (`/sys/fs/cgroup/cpu.max`) が使えるか (`limits.test.ts`)。
- 5000 件の小ファイルを作る試験の所要時間 (`ingest.test.ts`)。
- `host-exposure.test.ts` の RecordingRunner が、stage 削除前に `docker inspect` と `logs` を取れるか。

## モックだけの試験と実 Docker の試験

| 区分 | 場所 | 内容 |
|---|---|---|
| モックの試験 | `packages/*/test`、`apps/controller/test`、`packages/*/test/*` | command runner の差し替え、git の実リポジトリ (ローカル)。`npm test` |
| 実 Docker の試験 | `tests/docker/` | 実際の container・network・volume・proxy。`npm run test:docker` (`AIDD_DOCKER_TESTS=1`) |
| e2e | `tests/e2e/` | controller と runner の連携。`npm run test:e2e` |

`publish.test.ts` は、実 git と実ローカル bare remote を使うが、container の中では動かさない。
container 側の publish stage の経路は `staged-run.test.ts` と `host-exposure.test.ts` が通す。

## 未確認

- **実際の claude CLI**: 試験では偽の claude (`tests/docker/fixtures/fake-claude`) を使う。実モデルは呼んでいない。
- **GitHub 側の権限** (ruleset・PAT の範囲): 未確認。aidd #230 (所有者の承認待ち)。publish の試験はローカル bare remote だけ。
- **別の runtime**: OrbStack 2.2.5 の1つだけ。Docker Desktop や Linux ホストでは未確認。
- **Claude Code が proxy の環境変数を尊重するか**: 未確認。試験は proxy 経由の HTTP を直接 curl で確かめる。
- **controller の再起動**: lifecycle の試験は「ホストの異常終了」を、ラベル付きリソースを残すことで模擬するだけで、実際の controller の再起動は試していない。
- **HTTP のリダイレクト**: 許可されたホストから許可外のホストへのリダイレクトを拒否する試験は `it.todo`。リダイレクトする無害な既知の許可先を選んでいない。
- **squid の版、image の digest、カーネルと cgroup の値**: 未取得。
- **同時に2つ以上の run を動かす負荷**: 2 run の試験は1組だけ。
- **長時間の実行**: 試験は短時間の run だけ。

## 残るリスク

- 許可したドメインへの持ち出しは、ドメインの制限では防げない。`api.anthropic.com` には、プロンプトとして workspace の内容と Issue 本文が送られる (spec の「通信」節)。
- model token は、モデルのプロセス (claude の子プロセス、Bash ツール) から読める。
- tmpfs は VM のメモリを使う。workspace・output・tmp の上限の合計が VM のメモリを超えないように決める必要がある。
- VM の root とコンテナの root は同じで、user namespace は使わない。カーネルや OrbStack の脆弱性は境界を越えうる。
- GitHub 側の権限は実測していない (上記 #230)。

この文書は開発側の証拠材料であり、AC-PROC-003・AC-PRIV-001〜007 の適合判定ではない。
