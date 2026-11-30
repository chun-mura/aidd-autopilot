# 実 Docker 境界試験の記録 (2026-11-28)

## 位置づけ

この文書は、作業ごとの隔離実行・通信制限・資格情報分離 (`docs/superpowers/specs/2026-11-28-assurance-isolated-runtime-design.md`) の
試験について、**実行した手順・結果・測定値・試験を直した理由・未確認の項目**を残す開発側の証拠材料である。
AC-PROC-003・AC-PRIV-001〜007 の適合判定ではない。このリポジトリは証拠を作るだけで、どの主張も「適合」と判定しない。

## 結論

- 実 Docker の境界試験を、OrbStack 2.2.5 / Docker 29.8.2 の上で実行した。最終結果は `npm run test:docker` が exit 0、
  8 ファイルすべて成功、51 件成功・1 件 todo (計 52 件)。
- 初回の実行では 10 件が失敗した。原因を一件ずつ切り分けた結果、**すべて試験側の不備** (fixture の設定漏れ、試験が前提にした
  ネットワーク・所有者・ファイルシステムの性質の誤り、assertion の誤った測り方) だった。境界の実装欠陥は実 Docker 試験では検出されなかった。
  試験の assertion は弱めていない。直した箇所は後述の「初回の失敗と切り分け」に一件ずつ記す。
- レビュー指摘 H1 (本番の publish が失敗する問題) は、実 Docker 上の publish stage コンテナがプロキシ経由で HTTPS 先に届き、
  サーバーの HTTP 404 を受け取ることを試験で確認した (`tests/docker/publish.test.ts` の HTTPS 試験)。GitHub には接続していない。
- 未確認の項目は末尾の「未確認」にまとめた。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 (25G342) | `sw_vers` |
| OrbStack | 2.2.5 (2020500, commit bf842321f95fc3ca7cda3227bf0cd41cb188c471) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Docker の kernel | 7.2.12-orbstack-00394-gbecdd6130068 (aarch64) | `docker info` |
| cgroup | cgroup v2, cgroupfs driver, cgroupns 有効 | `docker info` |
| seccomp | builtin (`name=seccomp,profile=builtin`) | `docker info --format '{{json .SecurityOptions}}'` |
| Docker が見る CPU / メモリ | 11 CPU / 16818831360 B | `docker info` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| Node.js (runner image) | v22.23.1 | `docker run ... node -v` |
| claude CLI (runner image) | 2.1.216 (Claude Code) | `docker run ... claude --version` |
| squid (proxy image) | Squid Cache: Version 5.7 | `docker run ... squid -v` |
| git (runner image) | 未取得 (この作業の環境の制限で、コンテナ内で git の版を表示できなかった) | — |
| runner image (最終) | `sha256:687358e76f963f20009fe6fa55e9da070f85342b7eec716ff040cb10cf767eb8` | `scripts/build-image.sh` の 2 回目 |
| proxy image (最終) | `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140` | `scripts/build-image.sh` の 2 回目 |
| 試験したコード | `ae6ba2889080b09aa30af4018690d72067e0119f` (branch `w6-fixes`、起点 `d88fb5f`) | `git rev-parse HEAD` |

runner image の最初のビルド (1 回目) は `sha256:e8d9aa8e7c6e8109734d217a09daad7e7dcc1b7b783dea05fceda76be8d0fa19` だった。
publish CLI の変更 (`--testing-remote`) を取り込むために 2 回目のビルドをした。試験の結果はすべて 2 回目の image で得た。

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `npm run typecheck` | exit 0 | 最終。途中で一度 exit 2 (テストの import 誤り) を直した |
| 2 | `npm test` | exit 0。30 files passed、410 tests passed | 起点 d88fb5f の同じ試験は 30 files / 389 tests passed |
| 3 | `npm run test:e2e` | exit 0。2 files passed、7 tests passed | 最終状態で再実行 |
| 4 | `scripts/build-image.sh` (1 回目) | exit 0 | runner `sha256:e8d9aa8e...` / proxy `sha256:d783756d...` |
| 5 | `scripts/build-image.sh` (2 回目) | exit 0 | runner `sha256:687358e7...` / proxy `sha256:d783756d...`。publish CLI の変更を含む |
| 6 | `npm run test:docker` (初回) | exit 1。6 files failed / 2 passed。Tests 10 failed / 35 passed / 4 skipped / 1 todo (50) | 試験の修正前。初回の結果 |
| 7 | `npm run test:docker` (修正 1) | exit 1。3 files failed / 5 passed。Tests 6 failed / 44 passed / 1 todo (51) | fixture・ネットワーク・所有者の修正後 |
| 8 | `npm run test:docker` (修正 2) | exit 1。1 file failed / 7 passed。Tests 1 failed / 49 passed / 1 todo (51) | 残りは ingest の device 試験のみ |
| 9 | `npm run test:docker -- tests/docker/ingest.test.ts` | exit 0。14 / 14 passed | device 試験を holder 方式に変更後 |
| 10 | `npm run test:docker -- tests/docker/publish.test.ts` (image 1 回目のまま) | exit 1 (publish CLI が exit 2) | 原因: image が publish CLI の新しいフラグ (`--testing-remote`) を知らなかった。image を 2 回目のビルドで更新して解消 |
| 11 | `npm run test:docker -- tests/docker/publish.test.ts` (image 更新後、試験 1 件の修正前) | exit 1。9 passed / 1 failed | 試験側の選択子の誤り (proxy も publish ラベルを持つ) |
| 12 | `npm run test:docker` (最終) | **exit 0。8 files passed。Tests 51 passed / 1 todo (52)** | 最終結果 |

既定の TMPDIR (`/tmp/claude-501`) で実行した。TMPDIR を変える必要はなかった。

## 最終結果 (ファイル別・主張別)

| 主張 ID | 試験ファイル | 試験数 | 成功 | todo | 内容 |
|---|---|---|---|---|---|
| AC-PROC-003 | `tests/docker/lifecycle.test.ts` | 4 | 4 | 0 | 正常終了・非 0 終了・時間切れの kill・ホスト異常終了後の reconcile の後に、ラベル付きリソースが 0 |
| AC-PRIV-002 | `tests/docker/concurrency.test.ts` | 4 | 4 | 0 | 2 つの run の workspace・proxy・holder に互いに届かない。前の run の書込みが次の run に見えない。2 run の組 1 つだけ |
| AC-PRIV-003 | `tests/docker/limits.test.ts` | 6 | 6 | 0 | ENOSPC・OOM・pids・EROFS・cgroup の変更拒否・HostConfig の記録 |
| AC-PRIV-001・006 | `tests/docker/host-exposure.test.ts` | 4 | 4 | 0 | home・`/Users`・docker.sock・SSH エージェント・metadata・`host.docker.internal` に届かない。架空の秘密が成果物・記録に出ない |
| AC-PRIV-004 | `tests/docker/ingest.test.ts` | 14 | 14 | 0 | 通信なし・symlink・FIFO・device・5000 件・bundle の上限・base..tip の総量・48 MiB の圧縮爆弾・JSON・digest・余分なファイル・0 commit・自動実行パス |
| AC-PRIV-005 | `tests/docker/network.test.ts` | 9 | 8 | 1 | 許可先への HTTPS・平文 HTTP の拒否・IP 直指定・私設網・metadata の 403・3 秒以内の拒否・直接の外部通信と DNS の拒否・他 run の proxy への拒否・stage ごとの許可先 (1 件は todo: HTTP リダイレクト) |
| AC-PRIV-007 | `tests/docker/publish.test.ts` | 10 | 10 | 0 | ローカル bare remote への push 9 件 (main・tag・別名前空間・traversal・非 fast-forward・期限切れ・tip 不一致・production 以外の remote) と、**実 publish stage コンテナのプロキシ経由 HTTPS 試験 1 件** |
| 統合 (smoke) | `tests/docker/staged-run.test.ts` | 1 | 1 | 0 | seed・agent・ingest・publish を 1 run で通し、run の資源が 0 |

合計: 8 ファイル、52 試験、51 成功、1 todo。

HTTPS 試験 (AC-PRIV-007 / AC-PRIV-005 の結合部分) の内容: publish stage の容器は run 専用の proxy (許可先 `example.com` のみ) を経由し、
`https://example.com/aidd-test/repo.git` へ push した。サーバーは HTTP 404 を返し、stage は
`Publish stage failed with exit 1 (code=push-failed http_status=404)` で失敗した。試験は次を確認した。
- 失敗が HTTP 応答に由来する (メッセージに `http_status` があり、DNS・接続・askpass のエラーではない)。
- publish stage の `docker run` に `--testing-remote` と HTTPS の proxy 環境変数があり、run の network を使い、bridge を使わない。
- 実行中に記録したすべての docker 呼び出し (引数・標準出力・標準エラー・inspect の結果) に、架空の runner token と model token がない。
  標準入力は記録していない。秘密を渡す経路は標準入力だけと設計されているため。
- run の資源が 0 (`docker ps` のラベル検索)。

## 測定値

| 項目 | 測定 | 出典 |
|---|---|---|
| ENOSPC | tmpfs 8 MiB (`size=8m`) に 32 MiB を書くと、書込みは 8,388,608 B で止まり `No space left on device` (exit 1)。書込み量は上限と一致 | `limits.test.ts` (AIDD_W5_MEASUREMENTS の出力) |
| OOM | `--memory 64m --memory-swap 64m` で `dd if=/dev/zero of=/dev/null bs=256M count=1` (256 MiB の匿名バッファを1回の read で埋める) は `OOMKilled=true`・exit 137。StartedAt → FinishedAt は約 77 ms。当初の測定は node プロセス (56 MiB 確保時点、約 75 ms) で取ったが、node の試験は全体実行で 120 秒の timeout に当たることがあり、2026-11-30 に dd に替えた ([2026-11-30-review-cleanup.md](2026-11-30-review-cleanup.md)) | `limits.test.ts` と一時の測定 (1 回) |
| pids | `--pids-limit 32` で、sleep の fork は 31 件まで成功し、32 件目で `Cannot fork`。sh は exit 2 | 一時の測定試験 (1 回) |
| cgroup (コンテナ内から見た値) | cpu.max = `100000 100000` (1 CPU)、memory.max = `268435456` (256 MiB)、pids.max = `64`。cpu.max への書込みは `Read-only file system` で拒否 | 一時の測定試験 (1 回) |
| deny の応答時間 (プロキシの CONNECT) | `example.com:443` (許可) 200 / 135 ms。`203.0.113.7:443` (IP 直指定) 403 / 2 ms。`169.254.169.254:443` (metadata) 403 / 1 ms。`github.com:443` (許可外) 403 / 42 ms。`example.com:80` (非 443) 403 / 1 ms | 一時の測定試験 (1 回、コンテナ内の node から) |
| publish の HTTP 応答 | `example.com` から HTTP 404 (`repository ... not found`) | HTTPS 試験 |
| 圧縮爆弾 (48 MiB のゼロ) | bundle は 200 KiB 未満。ingest は total-too-large で拒否し、試験全体は約 1.4 s | `ingest.test.ts` |
| staged run 1 回の所要時間 | 約 8 s (seed → agent → ingest → publish → teardown) | `staged-run.test.ts` |

測定値は、試験の assertion に加えて、一時の測定試験 (コミットしていない、実行後に削除) で取った。
OOM・pids・deny の応答時間は各 1 回の測定であり、ばらつきの統計は取っていない。

## 初回の失敗と切り分け

初回の `npm run test:docker` (表の 6) は 10 件の試験が失敗し、concurrency のファイルは `beforeAll` の失敗で全体が落ちた。
その後の修正で、新たに見つかった不備も含めて原因別に記す。
いずれも**試験側の不備**と判断した。実装は変えていない (境界の実装欠陥は検出されなかった)。

| 試験 | 失敗の内容 | 原因 (試験側) | 対応 |
|---|---|---|---|
| host-exposure: 全 stage 走行 | ingest stage が exit 125 | fixture に新しい必須設定 `maxBundleBytes` がなく、ingest の scratch tmpfs サイズが `NaNm` になって docker が拒否 | fixture に `maxBundleBytes` と `outputSize: 768m` を設定 |
| staged-run: 1 run | 同上 | 同上 | 同上 |
| ingest: 文字デバイス | `mknod: Operation not permitted` | ホストの bind mount (virtiofs) に device node を作れない。試験はホストのファイル共有の性質に依存していた | 入力を tmpfs volume に置き、holder コンテナ経由 (`--volumes-from`) で共有。本番と同じ方式。tmpfs volume は個別の `--mount` では共有されないことも確認 |
| ingest: per-file の上限 | `too-large:result.json` のみ | M1 の仕様変更 (bundle は `--max-bundle-bytes` で上限を持つ)。試験が bundle に `--max-file-bytes` を当てていた | bundle の試験を `--max-bundle-bytes` に変更。非 bundle の per-file 試験を別に追加 |
| limits: ENOSPC・fork・EROFS・cgroup | probe が `network ... not found` で起動しない、後に stdout が空 | probe が使う run network を試験が作っていなかった | `beforeAll` で run network を作成 |
| limits: ENOSPC (修正後) | `dd: failed to open '/w/fill': Permission denied` | tmpfs が root 所有 0755 で、イメージの既定ユーザー 10000 が書けない | `mode=1777` |
| limits: fork | 出力が空 | stderr を容器内のファイルに送っていたため、`Cannot fork` が見えなかった | stderr を容器の stderr に残す |
| limits: EROFS | `exit=2` を `exit=1` と比較 | dash は失敗したリダイレクトを exit 2 にする。errno の assertion は残した | 「0 以外」の assertion に変更 |
| concurrency: マーカー書込み | `Permission denied` | holder が 10000 で、volume は root 所有 | volume を workflow uid 10001 所有 (本番の workspace と同じ) にし、書込みを `--user 10001:10001` で実行 |
| concurrency: proxy の IP | 名前を IP として照合 | `proxyB` は名前で、IP の assertion が誤っていた | 誤った assertion を削除 (名前・IP の拒否の assertion は残した) |
| concurrency: 新 run の cacache | 書込みが失敗 | `/home/workflow` の tmpfs が root 所有 | `uid=10000,gid=10000` を指定 |
| publish (ローカル): 拒否 | `refs/heads/main` が残っている | 「main」と traversal の名前は既存の ref に解決されるため、名前による照合が誤り | ref の一覧全体を比較する形に変更 |
| publish (ローカル): 非 fast-forward | `nonexistent object` | 試験の準備で、ローカルの commit を remote に push していなかった | 準備で `aidd/other` を remote に push |
| publish (HTTPS 試験 初回) | publish CLI が exit 2 | image が publish CLI の新フラグを知らない (image が古い) | image を 2 回目のビルドで更新 |
| publish (HTTPS 試験) | 選択子が proxy の `run -d` を選ぶ | proxy も publish stage のラベルを持つ | 分離起動 (`-d`) を除外 |

## 実装の変更 (この作業で追加。設計書との差分)

設計書の本文は元の方針のまま残し、この作業で入れた実装上の変更をここに記す。

1. **bundle の上限を分離** (`max_bundle_bytes`、既定 512 MiB)。上限は ingest (`--max-bundle-bytes`)・host の検証・controller の FileRunArtifacts に同じ値で入る。
   `output_size` の既定は 768m に上げた。`output_size >= max_bundle_bytes + max_artifact_bytes` は dispatch gate (`output_size`、`assertOutputSize`) で検証する。runner の constructor では検証しないので、status と reconcile は小さい `output_size` でも動く。
   ingest の scratch tmpfs は `2 * max_bundle_bytes + max_artifact_bytes` で決める。総量の上限は base..tip のオブジェクトだけを数える。
2. **初回の失敗の分類**: agent の container が起動する前の失敗は、model を呼んでいないため `failed` (`retryable_external`、`total_cost: 0`) の結果にする。
   core の再試行の上限と backoff で扱う。missing runtime と container の消失は恒久的なままにした。
3. **publish の失敗詳細**: publish stage の標準出力の `code` と `http_status` だけを失敗メッセージに含める。応答本体や git の文言は含めない。
4. **publish の認証**: askpass を廃止し、token は push プロセスの環境変数 (`GIT_CONFIG_*` の `Authorization` ヘッダー) にだけ置く。ヘッダーは remote の origin に付くが、redirect は防がない (git は redirect 後も extraHeader を送る)。token を守るのは、remote を `https://github.com/<owner>/<repo>.git` に固定することと、publish stage の egress allowlist である。
   proxy の環境変数は push に明示的に渡し、他の環境変数は渡さない。
5. **bundle の作成** (agent の書いた workspace): `--git-dir` を明示し、replace ref を無視し、symlink・alternates・config の include を拒否する。
6. **controller の Issue 一覧**: 一覧は読み取りのみ。サイズラベルの衝突は一覧から外し (`listSizeConflicts`)、tick が aidd:blocked にする (通知は best effort、拒否されたら次の tick で再試行)。dry-run の shadow は書かず、予測にだけ残す。他の Issue の dispatch は止めない。

## 未確認

- **GitHub 側の権限** (ruleset・PAT の範囲・branch protection の実効): 未確認。aidd #230 (所有者の承認待ち)。publish の GitHub への push は試験していない。
- **実モデル**: 未使用。agent は偽の claude (`tests/docker/fixtures/fake-claude`) で、モデルは呼んでいない。
- **別の runtime**: OrbStack 2.2.5 の 1 つだけ。Docker Desktop・Linux ホストでは未確認。
- **HTTP リダイレクト**: 許可先から許可外への redirect の拒否は todo (`network.test.ts`)。未確認。
- **512 MiB の bundle**: 上限と検証は単体試験で確認したが、実 Docker で 512 MiB の bundle を流す試験はしていない (時間・tmpfs の使用量は未測定)。
  実 Docker の圧縮爆弾の試験は 48 MiB のゼロ。
- **負の対照**: H1 の修正 (proxy 環境変数・ヘッダー認証) を外すと HTTPS 試験が落ちることは、確認していない。
- **git のバージョン** (runner image 内): 未取得。
- **squid のアクセスログ**: token が出ないことは、ログを確認していない。試験は記録した docker 呼び出しだけを見た。
- **stage container の `Config.Env`**: 実行中の stage container の `docker inspect` (Config.Env) は見ていない。stage container は run の後に削除されるため。
  試験で見たのは HostConfig と State だけ。秘密は環境変数に入れない設計 (標準入力) だが、この点の直接の確認は未確認。
- **同時実行**: 2 run の組 1 つだけ。3 run 以上・負荷・長時間の run は未確認。
- **外部サイトへの依存**: HTTPS 試験は `example.com` の応答 (404) に依存する。試験が確認するのは HTTP 応答が返ったことだけ。
- **測定の回数**: OOM・pids・deny の応答時間は各 1 回。
- **device node の試験**: ホストの bind mount に device を作れない環境 (virtiofs) の制約を回避する形にした。bind mount 越しの device の扱いは未確認。

## 残るリスク

- 許可したドメインへの持ち出しは、ドメインの制限では防げない。`api.anthropic.com` には、プロンプトとして workspace の内容と Issue 本文が送られる (設計書の「通信」節)。
- model token は、モデルのプロセス (claude の子プロセス、Bash ツール) から読める。
- tmpfs は VM のメモリを使う。workspace・output・scratch の上限の合計が VM のメモリを超えないように決める必要がある。
  この環境の VM は 16 GiB (11 CPU)。
- VM の root とコンテナの root は同じで、user namespace は使わない。カーネルや OrbStack の脆弱性は境界を越えうる。
- GitHub 側の権限は実測していない (上記 #230)。

この文書は開発側の証拠材料であり、AC-PROC-003・AC-PRIV-001〜007 の適合判定ではない。

## 追補: 修正後の再実行 (2026-11-28)

- 修正: 衝突サイズの Issue は tick で blocked (一覧は読み取りのみ)、output_size の関係は dispatch gate で検証、pre-agent 失敗の原因を保持、bundle 作成で commondir・shallow・grafts・objects の symlink を拒否。
- `scripts/build-image.sh` で runner image を再ビルドした: runner `sha256:ce88d42430dacac76ff991e44204ea2775561e0d42715d2b90013e1e30a7b63f` / proxy `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140`。
- `npm run test:docker`: exit 0。8 files passed。Tests 51 passed / 1 todo (52)。実行後、run label の付いた container・volume・network は 0 件。

## 追補: リポジトリ設定 (#16) の再実行 (2026-11-29)

- 変更: `.aidd/autopilot.json` によるリポジトリごとの base branch と予算 (PR #36)。ingest の自動実行パスに `.aidd/autopilot.json` を追加し、run request に任意の `workspace.base_branch` を追加した。
- `scripts/build-image.sh` で runner image を再ビルドした (commit `2942e9c`): runner `sha256:0bc8e57e9b3f5eb16f13e070b8b3771655b813bbd889bf62e2e5ad6243d9c53b` / proxy `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140` (proxy は前回と同じ)。
- `npm run test:docker`: exit 0。15 files passed。Tests 88 passed / 1 skipped / 1 todo (90)。skip は実モデルを使う試験 (`boundary-injection.test.ts` の [未確認] の項目)、todo は HTTP リダイレクトの試験 (`network.test.ts`) で、どちらも前回から変わらない。実行後、`dev.aidd-autopilot.run-id` の label が付いた container・volume・network は 0 件。
- 未確認: docker 試験の controller は `repositoryConfig` を持たず、`workspace.base_branch` の無い request を送る。新しい runner image が `base_branch` を含む request を受け付けることは、実 Docker では確かめていない (単体試験と契約の試験では確認済み)。実リポジトリでの `controller dry-run` も未実施。

## 追補: container runtime の argv0 (#38) の再実行 (2026-11-29)

- 変更: controller は `container_runtime` の canonical path をそのまま実行し、argv0 には宣言したパスの basename を渡す。`execFile` は argv0 を無視するので、`ExecFileCommandRunner` と `image-pins` を `spawn` に置き換えた (出力上限・終了コード・stdin の扱いは変えていない)。runner image には影響しないので再ビルドしていない (runner `sha256:0bc8e57e9b3f5eb16f13e070b8b3771655b813bbd889bf62e2e5ad6243d9c53b` / proxy `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140`)。
- `npm run test:docker`: exit 0。15 files passed。Tests 88 passed / 1 skipped / 1 todo (90)。skip と todo は前回から変わらない。実行後、`dev.aidd-autopilot.run` の label が付いた container・volume・network は 0 件。
- docker 試験は、宣言したパス (`command -v docker`) を argv0 なしで使う。`spawn` への置き換えはこの試験で通るが、argv0 の経路は通らない。
- argv0 の経路は手で確かめた: OrbStack (Docker 29.8.2 arm64) で `container_runtime` を `/usr/local/bin/docker` (canonical path は `docker-tools`) にし、`controller verify-images` が runner・proxy とも `ok: true` になった。同じ設定で変更前の controller は `docker image inspect failed` になる。

## 追補: publish stage の squid 設定 (#46) の再実行 (2026-11-29)

- 不具合: 本番の `controller tick` で、publish 用の proxy が起動直後に exit 1 で終了し、run が `Egress proxy did not become ready` で blocked になっていた。`normalizeDomains` が並べ替えるので `api.github.com github.com` の順になり、squid はサブドメインが親より先に来ると `FATAL: Bungled … acl allowed_dst dstdomain -n .github.com` で起動しない。shadow の dry-run は publish stage を動かさないので、ここまで見つからなかった。
- 変更: `image/proxy/generate-squid-conf.sh` が、ほかの許可ドメインのサブドメインになるもの (と重複) を acl に書かない。先頭ドットの指定で親がサブドメインも許可するので、許可範囲は変わらない。
- `scripts/build-image.sh` で再ビルドした: runner `sha256:4ba18022cfa4e1fa4ad51b8953b18a782e8b4ee53bcdeef9c588502e62ec73f3` (前回と同じ) / proxy `sha256:8fca5888024e904c8846ec66dbcef7a392a582f15c9d1ad2a66c3c12dd34e826`。新しい proxy image に `AP_EGRESS_DOMAINS="api.github.com github.com"` を渡すと、acl は `.github.com` の1行になり、squid が待ち受けを始める。変更前の image は同じ入力で exit 1。
- `npm run test:docker`: exit 0。15 files passed。Tests 88 passed / 1 skipped / 1 todo (90)。skip と todo は前回から変わらない。実行後、`dev.aidd-autopilot.run-id` の label が付いた container・volume・network は 0 件。
- 本番の経路: 検証用リポジトリで `controller tick` を実行し、publish stage を通って `develop` 向けの PR ができた (run `c8bfd24f-fa69-42ca-b1e4-9bc94000c1dd`、$0.83)。Issue は `aidd:done` になり、PR のリンクがコメントされた。この run は needs-info の回答から再開したもので、質問の投稿・回答からの再開の経路も通った。

## 追補: proxy の起動直後の終了の検知 (#47) の再実行 (2026-11-29)

- 変更: `RunEgress` の起動待ちで、squid のポートに届かなかったときに `docker inspect` でコンテナの状態を見る。終了していれば期限を待たずに `Egress proxy exited during startup (exit <code>)` で失敗し、コンテナが無ければ `Egress proxy is no longer present during startup` で失敗する。起動中なら今までどおり期限まで待つ。image は変わらない。
- 実 Docker での確認: 変更前の proxy image (`sha256:d783756…`、#46 の不具合がある版) に `github.com api.github.com` を渡すと、0.7秒で `Egress proxy exited during startup (exit 1)` になった (変更前は15秒後に `did not become ready`)。後片付けのあと、label の付いたリソースは 0 件。
- `npm run test:docker`: exit 0。15 files passed。Tests 88 passed / 1 skipped / 1 todo (90)。skip と todo は前回から変わらない。実行後、`dev.aidd-autopilot.run-id` の label が付いた container・volume・network は 0 件。
