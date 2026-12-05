# aidd-autopilot

> [!WARNING]
> **退役した (2026-12-05)。このリポジトリは保守しておらず、archive する。新しく使い始めないこと。**
>
> Issue のラベルから実装を動かす流れは、Anthropic が保守している [claude-code-action](https://github.com/anthropics/claude-code-action) に aidd plugin を入れる形に置き換えた。手順と制約は aidd の [利用側プロジェクトの設定](https://github.com/chun-mura/aidd/blob/main/docs/guides/project-setup.md#issue-のラベルから実装を動かす-任意) にある。置き換え先では PR は人が Issue のリンクから作る。コンテナの隔離、squid による egress の許可リスト、1タスクあたりの USD 予算と緊急停止、follow-up への自動の追従は無いので、private のリポジトリで、Issue とコメントを書く人を全員信頼できる場合だけ使う。経緯は chun-mura/aidd#344 と chun-mura/aidd#348。
>
> **image に vendor した aidd の pin (`image/vendor/LOCK.json`、0.122.0) を上げないこと。** aidd は 0.136.0 で `skills/autonomous-review/` を、0.139.0 で `skills/knowledge-proposal/` を削除した。pin を上げると、risk フェーズが `risk_criteria_unavailable` で失敗し、knowledge フェーズも呼ぶ skill を失う。
>
> **既に動かしている場合の片付け**:
>
> 1. `bin/aidd-autopilot controller stop --reason "retired"` で進行中の run を止める
> 2. watcher を外す。macOS は `launchctl unload ~/Library/LaunchAgents/com.aidd-autopilot.watcher.plist` の後にその plist を消す。Linux は `systemctl --user disable --now aidd-autopilot-watcher.timer`
> 3. 対象リポジトリから GitHub App を uninstall し、`~/.aidd-autopilot/` (App の秘密鍵と `config.json` を含む) を消す
> 4. 不要なら、対象リポジトリの `aidd:*` ラベルと `.aidd/autopilot.json` を消す
>
> 以下は退役前の説明で、更新していない。

GitHub Issue に `aidd:run` ラベルを付けると、隔離された Docker の stage 群が
triage → 設計 → 実装 → 検証を実行し、pull request を作る。マージするかどうかは人間が決める。

- **controller** (TypeScript): 状態と外部通知を一元管理する。PR 作成と Issue 更新は controller だけが行う
- **runner**: run ごとに使い捨ての stage コンテナを順に動かす ([実行の境界](#実行の境界-staged-runner))

関連文書:

- 設計書: `docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md`
- 作業ごとの隔離の設計: `docs/superpowers/specs/2026-11-28-assurance-isolated-runtime-design.md`
- 境界試験の実行状況: `docs/verification/2026-11-28-assurance-boundary-docker.md`

## 目次

- [前提](#前提)
- [セットアップ](#セットアップ)
- [使い方](#使い方)
- [運用](#運用) (緊急停止・解除・通知・image の検証・期間予算・集計レポート・保持期間・認証情報の失効)
- [設定項目 (config.json)](#設定項目-configjson)
- [リポジトリ設定 (.aidd/autopilot.json)](#リポジトリ設定-aiddautopilotjson)
- [実行の境界 (staged runner)](#実行の境界-staged-runner)
- [Egress 制限](#egress-制限)
- [本番 dispatch の検査](#本番-dispatch-の検査)
- [プラグインの pin を上げる](#プラグインの-pin-を上げる)
- [テスト](#テスト)
- [CI](#ci)

## 前提

### 環境

- macOS + Docker (または OrbStack)。Linux + Docker でも controller を動かせる (`scripts/install-systemd.sh`)。ただし Docker の境界試験 (`npm run test:docker`) は macOS でしか実行していない
- Node.js 22 以上、git
- `jq` `python3`、任意で `gh` (`brew install jq gh`。jq は `scripts/build-image.sh` が config に digest を書くときに使う。python3 は `scripts/install-launchd.sh` と `scripts/install-systemd.sh` が使う)
- Anthropic 認証: `claude setup-token` で発行した OAuth トークン、または API キー

### GitHub App

GitHub の認証は GitHub App 1つで行う。PAT は使わない。controller は App の秘密鍵から
installation access token (有効期限1時間) を自分で発行する。

- controller 自身の token: 設定した repository だけに絞り、下表の controller 用の権限で発行する。
  メモリ上にだけ置き、期限の10分前に発行し直す。ファイルにもログにも書かない。どのコンテナにも渡さない
- runner の token: publish stage の直前に run ごとに発行する。その run の repository 1つだけ、
  Contents Read+Write だけに絞る (`repositories: [<repo>]`、`permissions: {"contents": "write"}`)。
  publish stage にだけ stdin で渡す。agent stage が長くても、token の寿命はそこで減らない。
  期限が publish stage の上限 (300秒) と余裕60秒より短ければ、publish stage を起動せずに run を止める。
  publish stage が終わったあと (起動しなかった場合も) `DELETE /installation/token` で失効させる。
  失効に失敗しても run の結果は変えず、token を含まない警告を stderr に出す
- GitHub が返した token の権限と repository が要求と一致しなければ、その token は使わない
  (GitHub が暗黙に付ける Metadata Read は、応答にあってもなくてもよい)
- 秘密鍵は config の読み込み時には読まない。token が最初に要るときと、dispatch 前の release gate で読んで検査する。
  鍵ファイルが壊れていても dispatch が止まるだけで、`status`・`stop`・`resume`・`prune`、
  既存 run の reconcile とコンテナの片付けは動く (GitHub への書き込みが要る後始末は、鍵を直すまで失敗する)

App に付与する repository permission (installation token はこの範囲からさらに絞って発行する):

| 権限 | レベル | 使う側 | 理由 |
|---|---|---|---|
| Issues | Read and write | controller | ラベル・コメントの操作 |
| Pull requests | Read and write | controller | PR の作成と検索 |
| Contents | Read and write | controller は Read、runner は Write | `.aidd/autopilot.json` の読み取り、作業 branch の push |
| Administration | Read and write | controller | ruleset の `bypass_actors` は、ruleset に write できる呼び出し元にだけ返る |
| Actions | Read | controller | base branch の CI 失敗で起動する automation と、PR の CI 失敗で起動する follow-up run が、workflow run・失敗した job の名前・job のログを読む |
| Metadata | Read | 両方 | GitHub が必須にする |

controller の token は上表の controller 用の権限をちょうど要求し、GitHub が返した権限が一致しなければ使わない。
Actions Read を App に足す前にこの版へ更新すると、controller の token を発行できず tick が止まる。先に App に Actions Read を付けて
installation で承認してから更新する。承認していない installation では、token の発行が HTTP 422 で失敗し、そのエラーは要求した
権限 (`actions:read` を含む) と installation での承認が要ることを示す。GitHub が要求より少ない権限を返した場合は、足りない権限の名前を出す。
`doctor` の `github_app_token:<owner>` も同じエラーと、Actions: Read の承認を含む直し方を出すので、更新の前に `doctor` で確かめる。

Workflows 権限は付けない。runner の token は `.github/workflows/` を変える push ができない。
org / enterprise から継承した ruleset の `bypass_actors` は、App に Organization の Administration
権限が無いと見えない可能性がある (実 GitHub では未確認)。release gate は bypass actor が空だと確かめられない
ruleset を合格にしない (その場合は classic protection が条件を満たすときだけ通る) ので、どちらでも拒否側に倒れる。
App を ruleset の bypass actor に入れない (入れると release gate が dispatch を拒否する)。

作り方:

1. GitHub の Settings → Developer settings → GitHub Apps → New GitHub App (org の場合は org の Settings) で作る。
   Webhook は使わないので Active を外す。Callback URL も不要。
   "Where can this GitHub App be installed?" は "Only on this account" にする
2. 上表の repository permission を付ける。それ以外の権限と event は付けない
3. 作成後の画面で App ID を控え、"Generate a private key" で秘密鍵 (PEM) をダウンロードする
4. 秘密鍵を controller の利用者だけが読める場所に置く。controller は symlink、group / other に読める鍵、
   別の利用者が所有する鍵を release gate で拒否する:

   ```bash
   install -m 600 ~/Downloads/<app-name>.*.private-key.pem ~/.aidd-autopilot/github-app.pem
   rm ~/Downloads/<app-name>.*.private-key.pem
   ```

5. App の "Install App" から、対象 repository を持つ user / org に install する。
   "Only select repositories" で対象 repository だけを選ぶ
6. install 後の URL (`https://github.com/settings/installations/<id>`、org の場合は
   `https://github.com/organizations/<org>/settings/installations/<id>`) の数字が installation id。
   owner ごとに `github_app.installations` に書く

鍵が漏れた疑いがあるときは、App の設定画面で鍵を削除して新しい鍵を作り、`private_key_path` の中身を置き換える。
発行済みの installation token は最長1時間で切れる。

### 対象リポジトリ

- main に、pull request を必須とするブランチ保護 (直 push 禁止) を設定しておく。
  ruleset の bypass actor は空、classic protection は管理者にも適用し、PR bypass allowance は空にする
- 各リポジトリには `repository_model_data_policies` で、モデル API へ送るデータの分類・承認者・承認日
  (`YYYY-MM-DD`) を必ず設定する。ソースと Issue の本文は、モデル API への外部送信として扱う
- Issue title/body は不信データとして、明示的な delimiter 内に渡される。コメントは
  OWNER/MEMBER/COLLABORATOR の投稿だけを context に採用し、needs-info の再開にも同じ信頼条件を使う

## セットアップ

[前提](#前提) の GitHub App と対象リポジトリの準備が済んでいること。手順は `init` で config を作り、`doctor` が NG を出さなくなるまで直し、最後に watcher を常駐させる。

1. 依存を入れて controller をビルドする:

   ```bash
   npm ci
   npm --prefix apps/controller run build
   ```

2. `init` で config の雛形を作る。`~/.aidd-autopilot/config.json` (`--config` か `AIDD_AUTOPILOT_CONFIG` で変更可) を mode 0600 で書き、
   無い親ディレクトリは 0700 で作る。既にある親ディレクトリが group / other に開いていれば拒否する。
   端末から実行すると、引数で渡さなかった値を順に尋ねる。Claude の token は表示しない入力欄で受ける:

   ```bash
   bin/aidd-autopilot init
   ```

   引数で渡すこともできる。token は引数では受けない (shell の履歴とプロセス一覧に残るため)。
   端末でないときは標準入力から読む:

   ```bash
   pbpaste | bin/aidd-autopilot init \
     --repository <owner>/<repo>=/absolute/path/to/clone \
     --app-id 123456 \
     --private-key-path ~/.aidd-autopilot/github-app.pem \
     --installation <owner>=12345678 \
     --classification "<データ分類>" --approved-by "<承認者>" --approved-on 2026-11-30
   ```

   - `--repository` と `--installation` は繰り返せる。installation id は repository の owner ごとに要る
   - 秘密鍵はパスだけを書き、中身は読まずコピーもしない
   - 省略時の値: `--model-auth-mode oauth`、`--data-directory` は config と同じディレクトリ、`--container-runtime` は PATH 上の `docker`、`egress` は `allowlist`。資源の上限は [設定項目](#設定項目-configjson) の既定値になる
   - 既に config があれば上書きしない。`--force` を付けると、今の config を `config.json.backup-<時刻>` (mode 0600) に残してから書き直す
   - `--runner-image` と `--proxy-image` は、image をビルド済みのときだけ渡す。渡さなければ次の手順で書き込まれる

3. runner / proxy の image をビルドし、digest を config に書き込む:

   ```bash
   AP_CONTROLLER_CONFIG="$HOME/.aidd-autopilot/config.json" scripts/build-image.sh
   ```

4. `doctor` で、前提ツールと本番 dispatch のゲートをすべて検査する:

   ```bash
   bin/aidd-autopilot doctor            # GitHub への照会も行う
   bin/aidd-autopilot doctor --offline  # GitHub に繋がない項目だけ
   ```

   項目ごとに `OK` / `NG` / `SKIP` / `WARN` を出し、`NG` と `WARN` の下に `fix:` で直し方を出す。`NG` が1つでもあれば終了コードは 1。
   ゲートの判定は `controller tick` と同じ関数で行う ([本番 dispatch の検査](#本番-dispatch-の検査))。`doctor` が `NG` を出さなければ、同じ設定で tick の dispatch ゲートも通る。

   | 項目 | 検査する内容 |
   |---|---|
   | `node` `git` `docker` `jq` `python3` `gh` | 前提ツール。Node.js は 22 以上。`docker` はサーバーに繋がること。`gh` は任意 (無ければ SKIP) |
   | `config` | controller と同じ読み込み処理で config を読めること (mode 0600・所有者・JSON・各キー) |
   | `data_directory` | 所有者が自分の実ディレクトリで、経路に symlink も group / other が書ける祖先もないこと |
   | `emergency_stop` | 緊急停止中でないこと |
   | `egress` `image_digests` `output_size` | `egress: "allowlist"`、image が digest で固定されていること、`output_size` が bundle と artifact の上限の和以上であること |
   | `model_data_policy:<repo>` | repository ごとのデータ分類の承認記録 |
   | `github_app_key` | 秘密鍵が自分の所有する通常ファイルで、mode 0600 か 0400 の RSA の PEM であること |
   | `container_runtime` `image_pins` | runtime が実行でき、固定した digest の image がローカルにあること (`controller verify-images` と同じ) |
   | `host_capacity` | `max_concurrent_runs` が 2 以上なら、その数 × 1 run の資源上限が `docker info` の CPU 数・メモリに収まること。`max_concurrent_runs` の値は `config` の行に出す |
   | `workspace:<repo>` | `repository_workspaces` の clone の origin が、その repository であること |
   | `repository_config` | 各 repository の既定 branch の `.aidd/autopilot.json` を読めること。読めても内容が不正な repository は `WARN` (その repository の Issue だけ dispatch で止まる) |
   | `pull_request_required:<repo>@<branch>` | 解決した base branch と、`retry_wait` の run が固定した base branch に、PR を必須とする rule があること |
   | `github_app_token:<owner>` | installation token を実際に発行できること。確認後すぐに失効させる |
   | `service` | launchd の LaunchAgent (macOS) か systemd の user timer と service (Linux) が入っていて、run の worker を tick の終了後も残す今の版 (plist の `AbandonProcessGroup`、service の `KillMode=process`) であること。無いか古い版なら `WARN` (install スクリプトを再実行する) |

   `--offline` では `repository_config`・`pull_request_required`・`github_app_token` を SKIP する。
   `doctor` は run の記録を読むだけで、tick の lock も取らない (data_directory が無ければ、他のコマンドと同じく 0700 で作る)。
   出力に Claude の token と秘密鍵の中身は出さない。

5. `doctor` に `NG` が無くなったら watcher を常駐させる。macOS は `scripts/install-launchd.sh` (LaunchAgent が 60 秒ごとに tick を起動し、ログは `~/.aidd-autopilot/watcher.{out,err}.log`)。Linux は `scripts/install-systemd.sh` (systemd の user timer が 60 秒ごとに tick を起動し、ログは `journalctl --user -u aidd-autopilot-watcher.service`)。Linux でログアウト中も動かすには `sudo loginctl enable-linger <user>` が要る (スクリプトも注意を表示する)。tick が起動する run の worker は tick が終わっても動き続けるよう、plist は `AbandonProcessGroup`、service は `KillMode=process` を持つ。worker のログは `data_directory/production/logs/<run-id>.log`。もう一度 `bin/aidd-autopilot doctor` を実行し、`service` が `OK` になることを確かめる

## 使い方

### Issue のラベル

| ラベル | 意味 |
|---|---|
| `aidd:run` | 付けると自動で着手される |
| `aidd:size-S` / `-M` / `-L` | 規模の指定。1つだけ併用する (大小文字は正規化)。model の triage より優先され、S の場合は triage が設計を要すると判定しても設計フェーズを省略する (その場合は PR 本文に固定の1文を追記する)。ラベルがない場合は triage の `needs_design` で設計の要否を決める。競合する size ラベルは fail closed になる |
| `aidd:needs-info` | エージェントが質問した。リポジトリメンバーがコメントで回答すると自動で再開する |
| `aidd:split-proposed` | 1本の PR には大きいと判定し、実装に入らずに止めた (下記「大きな Issue の分割」)。付いている間は `aidd:run` を付けても実行しない |
| `aidd:blocked` | 詰まった。報告コメントと `data_directory/production/artifacts/<run-id>/` を確認し、対処後に `aidd:run` を付け直す |
| `aidd:automation` | controller が automation で作った Issue (下記「automation」)。状態のラベルではないので、状態が変わっても残る |

### 大きな Issue の分割

設計を実施した run で、最後の design-review が分割を要すると判定した (`split_needed`。目安は変更ファイル5超、
または独立してマージ可能な単位が2つ以上)、または `aidd:size-L` が付いている場合は、実装に入らずに止める。
triage の L だけでは止めない (設計を実施させ、分割の要否はその design-review が判定する)。

- controller はレビュー済みの設計書1ファイルだけの PR (`設計書: #<番号>`) を作り、親 Issue に固定文のコメントを付けて
  `aidd:split-proposed` にする。子 Issue は自動で作らない
- 人は設計書 PR をレビューしてマージし、コメントにある `/aidd:issue-split <設計書のパス> <番号>` を手元で実行して子 Issue を作り、
  子に `aidd:run` を付ける。設計書は信頼できない Issue 本文から作られ、このコマンドで LLM に読まれるので、
  変更が設計書1ファイルだけで指示文が無いことを確かめてからマージする
- 分割せずに進める場合: `aidd:size-L` が理由なら `aidd:split-proposed` と `aidd:size-L` を外してから `aidd:run` を付ける。
  design-review の判定が理由なら設計書 PR を閉じ、人が実装する (付け直しても同じ設計なら再び分割と判定される)
- 設計書のブランチが設計書の新規追加1件だけでない場合 (他のファイルを含む、既存の設計書を書き換えただけ) は
  `aidd:blocked` (`design_doc_not_added`) になる。agent と別のコンテナの ingest stage も、検証済みの bundle で同じこと
  (どの commit も設計書以外に触れないこと) を確かめ、外れた branch は push しない

設計は `docs/superpowers/specs/2026-11-17-split-child-issues-design.md`。

### PR のレビューへの追従 (follow-up run)

autopilot が作った PR に、信頼できる作者 (`OWNER`・`MEMBER`・`COLLABORATOR`) が「変更を求める」(Request changes) レビューを付けると、
controller は同じ PR の branch に修正の commit を足す run (follow-up run) を起動する。ラベルやコメントの操作は要らない。

- 対象は、controller が PR を作って成功にした時点で台帳 (`data_directory/production/pull-requests/<owner>__<repo>__<番号>.json`、owner-only) を作った PR だけ。
  人が `aidd/` で始まる branch から作った PR は対象にならない
- tick は台帳のある open の PR を、PR ごとに5分 (`follow_up.poll_interval_seconds`) おきに読む。reviewer ごとの最新の判断がまだ「変更を求める」の
  review のうち、まだ扱っていないものがあれば起動する。その review 本文と、同じ reviewer が同じ review に付けた inline コメントだけを渡す
- run は dispatch の時点の PR の先頭 (`head.sha`) から始まる。起動の直前に先頭が動いていれば何もせずに終わり (superseded)、次の polling で判断し直す。
  push は fast-forward だけで、push の直前に remote の先頭が変わっていないことを確かめる。変わっていれば push しない (`branch-moved`)。force push はしない
- 指摘ごとに fixed (直した commit の sha)・deferred・rejected と根拠を PR に返信する。inline コメントにはそのスレッドへ、review 本文への返事は PR へのコメント1件にまとめる
- commit が要らなかった (全部 deferred か rejected) ときは push せず、返信だけを書く (`no_changes`)
- `.aidd/autopilot.json` に `verify.commands` があれば、Issue の run と同じくハーネス検証を通す。通らなければ push しない
- リスク判定 (`review_risk`) は follow-up run では行わない。リスク判定の phase もラベルの付け直しも無く、PR には Issue の run が付けた判定がそのまま残る。
  follow-up の commit がリスクの高いパスに触れても判定は変わらないので、レビューする人が差分を見て判断する
- follow-up run が止まった (`blocked`・`failed`・質問) ときは PR にコメントする。Issue のラベルは変えない (`aidd:done` のまま)。
  実行中は PR に `aidd:running` が付く
- 上限: PR ごとに3回 (`max_runs_per_pull_request`)、合計 `max_usd_per_task` 分の予算 (`max_usd_per_pull_request`)、連続2回の失敗 (`max_consecutive_failures`)。
  どれかに達すると PR にコメントを1回書き、その PR では以後起動しない。止まった PR も閉じたかどうかは同じ間隔で読み、閉じたら台帳を閉じる (prune の対象になる)
- PR が base とコンフリクトしている (`mergeable_state` が `dirty`) ときは起動せず、人に解消を頼むコメントを書く (先頭と base の組み合わせごとに1回)
- 止まった PR を再開するコマンドは無い。再開するには、その PR の台帳のファイルを消す (回数・予算・処理済みの review も消えるので、
  消した後は既存の「変更を求める」review でも再び起動しうる)
- review の本文と inline コメントは、作者が信頼できる場合も信頼しないデータとして区切ってモデルに渡す。モデル API に送られるので、
  `repository_model_data_policies` の承認はこれも含めて行う
- `controller status` に follow-up の件数と止まった PR が出る。`prune` は閉じた PR の台帳を消す
- 緊急停止・cleanup・再起動時の引き継ぎ・並列実行の枠は Issue の run と同じに効く。dispatch の順は下記
- **CI の失敗**: PR の先頭 (`head.sha`) の GitHub Actions の run が全部終わり、1つ以上が `failure` か `timed_out` なら follow-up run を起動する。
  workflow ごとに最新の run だけを見る (re-run は前の run を置き換える)。`cancelled`・`skipped`・`action_required` は失敗に数えない。
  最新の run の作成から 120 秒たつまでは判断しない。同じ先頭の sha では1回しか起動しない (follow-up 自身の push で先頭が変わると、新しい先頭の CI で判断し直す)
  - run には失敗した job (最大3件) を `ci-<job id>` の指摘として渡す。中身は workflow 名・job 名と、ログの末尾 (取得は 1 job あたり 5 MiB・30 秒まで、
    渡すのは末尾の約 7000 文字) で、token の形 (`ghp_`・`github_pat_`・`AKIA`・`xox?-`・`sk-ant-`・秘密鍵) は `[REDACTED]` に置き換える。
    これは見落としを減らすための処理で、境界ではない。ログが取れなかった job は、名前だけを渡してそう書く
  - ログは信頼しないデータとして `<UNTRUSTED_CI_LOG>` で区切り、review と同じ整形をしてからモデルに渡す。ログもモデル API に送られるので、
    `repository_model_data_policies` の承認はこれも含めて行う。ラベルや PR のタイトル・本文には入らない (返信は固定書式で、モデルの根拠文は code fence の中)
  - 同じ失敗 (失敗した `<workflow>/<job>` の組) が CI の follow-up の後にも続いた回数を数え、`max_consecutive_failures` (既定 2) に達すると止まって PR に書く
  - 回数・予算・コンフリクト・期間予算・緊急停止は review の follow-up と共通。`follow_up.ci: false` で CI の追従だけを止められる。
    GitHub Actions 以外 (他の App の check run、commit status) は見ない
  - App の権限は追加しない。automation (#78) で足した Actions: Read で読む

設計は `docs/superpowers/specs/2026-11-30-follow-up-runs-design.md`。

### 実行時の挙動

- tick は run の完了を待たない。空き枠 (`max_concurrent_runs` とリポジトリの `limits.max_concurrent_runs`) の分だけ
  dispatch し、run ごとに別プロセスの worker (`controller run-worker <run-id>`) を起動して返る。worker は run lock
  (`data_directory/production/locks/<run-id>.lock` への flock) を持ったまま、launch から PR・blocked までを進める
- 枠を使うのは `queued`・`starting`・`running`・`collecting` の run と、worker が持つ run。dispatch の順は、
  期限の来た `retry_wait` → 回答の付いた `aidd:needs-info` → follow-up run → `aidd:run` (Issue の作成日時の古い順、リポジトリをまたぐ)。
  リポジトリの上限で入らない Issue は飛ばし、他のリポジトリの Issue を入れる
- 終わっていない RunRecord がある Issue は dispatch しない (ラベルの変更が失敗しても二重にならない)。tick 同士は tick lock で直列になる
- worker が死んだ run (run lock が空いていて作業が残る run) は、次の tick が新しい worker に引き継ぐ。
  `starting`・`running`・`collecting` は dispatch ゲートより前に引き継ぎ、今までの再起動時と同じく blocked にして片付ける。
  `queued` (まだ何も起動していない run) は launch すると container が起動するため、dispatch ゲートを全部通った後にだけ worker に渡す
- Claude のレート上限だけは、セッション内で自動再試行する (1回・既定60秒待機)。
  認証エラーやその他の失敗は再試行せず `aidd:blocked` になる
- 各 Claude 呼び出しには残予算を `--max-budget-usd` として渡す。残予算が0なら呼び出さない。
  呼び出しは `acceptEdits` permission mode で行い、使えるツールを `--tools` で
  Read・Write・Edit・Glob・Grep・Bash・Skill・Agent に限る (`--allowedTools` は許可の確認を省くだけで、ツールを絞らない)。
  知見の phase だけは Read・Glob・Grep・Skill に限る

### automation (定時・base の CI 失敗からの起動)

リポジトリは default branch の `.aidd/autopilot.json` に `automations` を書くと、人が `aidd:run` を付けなくても controller に
Issue を作らせられる。作った Issue は `aidd:run` と `aidd:automation` を持ち、その後は人の Issue と同じ経路 (dispatch → PR) で進む。
merge は人が決める。設計は `docs/superpowers/specs/2026-11-30-automation-design.md`。

```json
{
  "schema_version": 1,
  "automations": [
    {
      "id": "flaky-tests",
      "trigger": { "ci_failure": { "workflows": ["ci"] } },
      "preflight": { "commands": ["sh scripts/is-flaky.sh"], "timeout_seconds": 120 },
      "issue": {
        "title_template": "flaky: {{trigger.workflow}} が base で失敗した",
        "body_template": "失敗した job を再現し、flaky なら直す。\n\n- run: {{trigger.run_url}}\n- jobs: {{trigger.failed_jobs}}"
      },
      "limits": { "max_fires_per_hour": 1, "max_concurrent": 1, "max_usd": 2 }
    },
    {
      "id": "weekly-deps",
      "trigger": { "schedule": { "cron": "0 1 * * 1" } },
      "issue": { "title_template": "依存の更新 ({{trigger.slot}})", "body_template": "patch の範囲で依存を更新し、テストを通す。" }
    }
  ]
}
```

- **前提**: config.json の `budgets.automation` に日次か月次の上限が無いと、automation は1つも起動しない (`dry-run` に
  `automation_budget_not_configured` と出る)。automation の Issue の run は、全体・リポジトリの上限に加えてこの上限にも数える
- **trigger**: `schedule.cron` は UTC の5欄 (分 時 日 月 曜日)。数・`*`・範囲 `a-b`・リスト `a,b`・刻み `*/n` `a-b/n` だけ。
  日と曜日の両方を指定すると、どちらかに合えば合う。`ci_failure.workflows` は GitHub Actions の workflow 名。base branch
  (`base_branch`、無ければ default branch) への push で完了した run のうち、workflow ごとに最も新しい run の結論が
  `failure` か `timed_out` なら起動する。同じ run で2回は起動しない。PR の CI 失敗は対象外
- **catch-up**: 止まっていた間の予定時刻をやり直さない。tick ごとに「今以前で最も新しい予定時刻」を1回だけ判定する。
  その時刻が `catch_up_window_minutes` (既定60分) より古ければ起動せずに `stale_slot` として捨てる。初めて見た automation
  (宣言を足した直後、data directory を作り直した直後) は、過去の予定時刻や過去の失敗では起動しない
- **上限**: `limits.max_fires_per_hour` (直近60分の起動回数、既定1)、`limits.max_concurrent` (その automation の Issue のうち、
  まだ PR に届いていない open のものと、進行中の起動の合計、既定1)、期間の予算。超えた起動は待たせずに捨て
  (`rate_limited`・`concurrency_limited`・`budget_exhausted`)、記録する。各値は config.json の `automation_max_fires_per_hour`・
  `automation_max_concurrent` 以下、`max_usd` はリポジトリの実効の `max_usd` 以下 (超えたら設定エラー)
- **枠**: 起動は人の Issue の dispatch の後に、残った枠 (`max_concurrent_runs`) だけを使う。進行中の起動は枠を1つ使う。
  枠が無いときは状態を進めず、次の tick でもう一度判定する
- **preflight** (任意): base branch の先頭の固定コピーの上で、network も秘密も無い container (`--network none`、uid 10001、
  read-only root、size 上限つき tmpfs、stage と同じ CPU・メモリ・pids の上限、run label つき) で `commands` を順に `sh -c` で動かす。
  全部 0 で終われば Issue を作る。0 以外・時間切れ・container の起動や固定コピーの準備の失敗は、どれも作らない (`preflight_failed`)。
  出力は GitHub にも通知にも出さない。終了コードと、整形した stderr の末尾 1 KiB だけを controller の状態に残す。
  HostConfig は `data_directory/production/artifacts/<fire-id>/limits.json` に残す
- **Issue の中身**: controller の App が作る。タイトルと本文は、リポジトリの所有者がレビューしたテンプレートと、controller が
  GitHub から読んだ構造化の値 (`{{trigger.<名前>}}`: schedule は `automation_id`・`slot`、ci_failure は `automation_id`・`workflow`・
  `run_id`・`run_url`・`head_sha`・`conclusion`・`failed_jobs`) だけ。値はエスケープする (改行・制御文字・不可視文字を除き、
  Markdown と HTML の記号、`@` を無害化。タイトルは英数字と一部の記号だけ残す)。job の名前は最大10件、各100文字。
  CI のログは載せない。本文の末尾に trigger の値の一覧と印 `<!-- aidd-automation:<repo>:<id>:<fire-id> -->` を付ける。
  workflow はこの本文も、人の Issue と同じく信頼しないデータとして扱う
- **automation の Issue の判定**: 印があり、作者が自分の App の bot (`<slug>[bot]`) の Issue だけ。印は誰でも書けるので作者で確かめる。
  その Issue の run は RunRecord に `origin: {"kind": "automation", ...}` を残し、`max_usd` を automation の `limits.max_usd` で狭める
- **状態**: `data_directory/production/automations/<owner>__<repo>__<id>.json` (最後に扱った予定時刻・workflow run id、直近の起動、
  直近50件の捨てた起動と理由) と、起動ごとの `data_directory/production/automation-fires/<fire-id>.json`。どちらも owner-only。
  tick は fire 記録を `queued` で書くだけで、preflight と Issue の作成は fire の worker (`run-worker <fire-id>`) が run lock の下で行う
  (`queued` → `preflight` → `creating` → `issue_created` / `skipped` / `stopped` / `failed`)。preflight 中に worker が死んだ fire は、
  次の tick が container を消してから `failed` にする (起動しない側に倒す)。Issue の作成は冪等 (同じ印の Issue があればそれを使う)
- 宣言から消した automation の状態は、次の tick で消える
- `controller dry-run` は判定だけを行い、`{"automations": [...]}` に automation ごとの判定 (`fired`・`waiting_for_slot`・捨てる理由など) を出す。
  状態を書かず、preflight も Issue の作成もしない
- `controller status` は automation ごとの最後の起動と結果、捨てた起動の件数と最新の理由、進行中の fire を出す

### コマンド

| コマンド | 用途 |
|---|---|
| `bin/aidd-autopilot init` | config の雛形を owner-only で作る ([セットアップ](#セットアップ)) |
| `bin/aidd-autopilot doctor [--offline]` | 前提ツールと本番 dispatch のゲートを全部検査し、項目ごとに直し方を出す |
| `bin/aidd-autopilot controller tick` | 1回実行する。本番の実行経路はこれだけ |
| `bin/aidd-autopilot controller run-worker <run-id>` | tick が内部で起動する。1つの run (または `fire-` で始まる automation の起動) を run lock の下で進める。手で起動する必要はない |
| `bin/aidd-autopilot controller status` | 状況を人向けに表示する。先頭に緊急停止と dispatch ゲートの状態、`budgets` があれば上限ごとの使用・予約・残り (上限で止まっていれば `budget_cap reached: daily` など。リポジトリの `.aidd/autopilot.json` で狭めた上限は GitHub を読まないので出ない)、続けて state ごとの件数、要対応の run の表 (対象 Issue・状態・stage・stage 経過・経過・消費額・run ID・理由)。表は未完了の run と、直近24時間に blocked・needs-info・failed・split-proposed になった run を出す (split-proposed の理由欄は判定の理由と設計書 PR)。stage は実行中 (starting・running・collecting) の run だけに出し、runner の親プロセス (host) が最後に起動した stage コンテナ (seed・deps・agent・ingest・publish) と、その起動からの経過時間である。親プロセスは各 stage コンテナを起動する直前に、run の workspace 直下の `progress.json` (owner のみ読み書き、どのコンテナもマウントしない場所) を置き換える。workflow の phase (triage・implement など) はコンテナの出力を ingest 前に読むことになるため出さない。ファイルが無い・読めない・形が違うときは「不明」と出す。それ以外の run は `-`。dispatch ゲートはローカルのもの (停止・egress・image digest・output_size・データ分類・App の鍵・container runtime・image pin・host の資源) だけ確認する。workspace と GitHub 側も含めた全項目は `doctor` で確認する |
| `bin/aidd-autopilot controller status --json` | RunRecord の JSON 配列を出す。実行中の run には表と同じ値の `progress` (`{ "stage", "stage_started_at", "stage_elapsed_seconds" }`、不明なら `null`) を足す |
| `bin/aidd-autopilot controller dry-run` | 外部更新を抑止した shadow 実行 |

shadow 実行は request、event、予測 result を owner-only の artifact directory に残すが、ラベル変更、
branch push、PR 作成は行わない。移行時の比較経路は削除済みである。移行判断と、未実施の private smoke に
伴う残存リスクは `docs/verification/2026-07-31-modular-core-cutover.md` に記録している。

運用のためのコマンド (`stop`・`resume`・`verify-images`・`cost`・`report`・`prune`) は次の節にある。

## 運用

### 緊急停止 (`controller stop`)

```bash
bin/aidd-autopilot controller stop --reason "<理由>"
```

停止は次の順で進む。

1. 最初に `data_directory/emergency-stop.json` (owner-only、一意な `id` つき) を書く。既にあれば書き換えず、
   最初の理由と時刻を残す。以後 `tick` と `dry-run` は新規 dispatch を拒否する
2. tick lock も run lock も待たない。未完了の run を1つずつ見て、run lock を取れた run (worker がいない run) は、
   stop が自分で cleanup して理由つきで blocked にする
3. worker が run lock を持つ run は、その run の stage container を `docker rm -f` で消す (label で絞る。冪等で、
   lock を取らない)。消された stage は失敗し、その run を持つ worker が cleanup のうえ `aidd:blocked` にする。
   並列に動いている全 run に、run ごとにこれを行う
4. 途中の stage は、起動前に停止 marker を確かめる。停止中なら次の stage (publish を含む) を起動せず、
   run は publish せずに終わる
5. 進行中の automation の起動 (fire) も同じく扱う。run lock を取れた fire は stop が container を消して `stopped` にする。
   worker が持つ fire は container を消し、その worker が preflight の失敗と停止を見て `stopped` にする。停止中の fire は Issue を作らない
6. worker が持つ run・fire が残る間だけ、最大30秒待ちながら 2・3・5 を繰り返す。それでも残れば、終了コード1で `pending_runs` に出す。
   marker は残るので、その後の dispatch も止まる。tick lock が空いていれば取り、その下で marker を読み直して出力する
   (`marker_read_under_lock`)

出力 JSON:

| フィールド | 内容 |
|---|---|
| `runs` | 停止対象の state、`branch`、`pull_request_url` |
| `pending_runs` | 終了時点で未完了のまま残った run |
| `container_removal_errors` | stage container の削除に失敗した run とそのエラー |

停止中の挙動:

- `tick` と `dry-run` は新規 dispatch を拒否する。reconcile と cleanup は動く。launchd・systemd の timer は止めない
- automation の判定もしない (状態を進めない)。resume の後は catch-up の規則で、止まっていた間の予定時刻のうち最も新しいものを最大1回だけ判定する
- `status` は停止中であることを表の先頭に出す (`--json` では stderr に出す)
- 同じ理由での再実行は安全。marker は残し、未完了 run だけを止める

停止後の確認: 停止が publish の後に始まった場合、branch (`aidd/...-<run_id>`) が remote に残ることがある。
`runs[].branch` を確かめ、残っていれば削除する。`pull_request_url` があれば、その PR を閉じる。

### 停止の解除 (`controller resume`)

```bash
bin/aidd-autopilot controller resume
```

- 未完了の run と automation の fire、label の付いた Docker resource が残っている間は拒否する
- tick lock を最大30秒待ち、取れなければ失敗する
- lock を取って検査したあと、同じ marker (`id`) であることを確かめてから削除する。
  検査の途中で別の停止が書かれた場合は拒否する

### 通知 (Webhook)

config.json に `notifications` を書くと、controller (host) が次のイベントを Webhook に POST する。
Slack の Incoming Webhook にそのまま送れる JSON (`text`) に、構造化した `event` を添える。

| イベント | いつ | 冪等の id |
|---|---|---|
| `needs_info` | run が質問を Issue に書いた | `<run_id>:needs_info` |
| `blocked` | run または Issue が blocked になった (GitHub に通知が届いた後。GitHub が恒久的に拒否した場合も送る)。`reason_code` と、コードごとに決まった短い理由を付ける | `<run_id>:blocked`、run の無い Issue は `issue:<冪等キー>` |
| `pull_request_created` | PR を作った | `<run_id>:pull_request_created` |
| `split_proposed` | 分割を提案した (`pull_request_url` は設計書 PR)。設計書 PR では `pull_request_created` は送らない | `<run_id>:split_proposed` |
| `emergency_stop` | `controller stop` が停止の処理を終えた。marker を書けなかったときも `marker_write_failed: true` を付けて送る (dispatch が止まっていない恐れがある) | `emergency_stop:<marker の id>` |
| `emergency_resume` | `controller resume` が marker を消した | `emergency_resume:<marker の id>` |
| `budget_cap_reached` | 期間の予算上限で Issue の dispatch を止めた。`period` (`daily`・`monthly`)、`period_key` (UTC の日・月)、`repository` (リポジトリの上限のとき)、`automation: true` (automation の上限のとき)、`cap_usd`・`spent_usd`・`reserved_usd` を付ける | `budget_cap_reached:<global\|repository:owner/repo\|automation>:<period>:<period_key>` (上限と期間ごとに1回) |
| `automation_discarded` | automation が Issue を作らなかった。`repository`・`automation_id` と理由のコード (`stale_slot`・`rate_limited`・`concurrency_limited`・`budget_exhausted`・`preflight_failed`) だけを付ける。trigger の値と preflight の出力は送らない | `automation_discarded:<owner/repo>:<id>:<trigger の鍵または fire id>` |

`reason_code`: `workflow_blocked`・`workflow_failed` (workflow が止まった・失敗した)、`retry_exhausted`、`task_limit_exhausted`、
`launch_failed`、`invalid_result`、`verification_failed` (ハーネスの検証が通らなかった)、`reconcile_failed`、`emergency_stop`、`question_limit`、`size_conflict`、`repository_config_invalid`。

- 送る内容: repository、Issue と PR の番号・URL、状態、`reason_code`、controller が書いた固定の理由、run id、時刻。
  Issue の本文・コメント・コード・PR の本文・モデルの出力・Issue に書いた block の文言・`stop --reason` の理由は送らない
- Webhook の URL は秘密として扱う。config.json には書かず、`notifications.webhook_url_file` が指す owner-only のファイル
  (controller の利用者が所有し、mode 0600 か 0400 の通常ファイル。symlink 不可) に1行で置く。`https` だけを受け付ける
  (`http` は loopback だけ)。読み込みは送信のときで、ログ・RunRecord・成果物・エラーに URL を出さない。redirect は追わない
- 配送は best effort。1回の試行は5秒で打ち切り、失敗したら1回だけ再試行する。それでも失敗したら
  `data_directory/notifications/failures.jsonl` に時刻・event id・種類・エラーコード (`timeout`・`network`・`http_<status>`・`url_file_invalid`・`internal`)
  だけを追記する。通知の失敗で run の遷移は止まらず、変わらない
- 送れた id は `data_directory/notifications/sent/` に記録する。crash の後に同じ遷移がやり直されても二重に通知しない。
  送れなかった id は、同じ遷移がやり直されたときに再送される
- 通知は遷移を保存する直前に送る。Webhook が応答しないと、その遷移が最大で約10秒遅れる (tick と worker)
- `controller stop` の間は通知を溜め、全 pass (container の削除と run の終了) の後に `emergency_stop` と一緒に並列で送る。
  Webhook が遅くても停止は待たない。送信を待つのは合計15秒までで、残りは各試行の timeout で終わる
- `prune` は cutoff より古い `sent/` の記録と `failures.jsonl` の行を消す
- `dry-run` (shadow) は通知しない
- 外部送信: Webhook の宛先には上記のメタデータ (リポジトリ名・Issue 番号・PR の URL など) が渡る。
  送るのは controller (host) で、コンテナの egress allowlist は関係しない。宛先を決めるときは、このメタデータの外部送信として扱う

### image の検証 (`controller verify-images`)

```bash
bin/aidd-autopilot controller verify-images
```

`runner_image` と `proxy_image` が、ローカルに存在し、固定した digest と一致するかを確かめる。
出力は image ごとの判定 JSON で、不一致・不在なら非0で終了する。
dispatch (`tick` / `dry-run`) も、container を起動する前に同じ検査を行い、不一致なら拒否する。

一致の判定:

- `sha256:<image ID>` 形式: image ID と一致すること
- `name@sha256:<digest>` 形式: ローカルの repository digest に含まれること
  (ローカルでビルドしただけの image は、こちらの形式では通らない)
- repository 名は正規化してから比べる。tag 付きの `name:tag@sha256:<digest>` は tag を捨てて比べ、
  `docker.io/` と `index.docker.io/` の接頭辞、Docker Hub の名前空間なし (`busybox`) の `library/` を補って比べる
- registry が違う、または repository 名が違う参照は一致しない

rollback: 設定の `runner_image` / `proxy_image` を以前に固定した digest に戻し、`verify-images` が通ることを
確かめる。設定を戻すだけで、コードは戻さない。ただし `workspace.base_branch` が入る前に build した runner image は
新しい request を拒否するため、runner の digest をこの変更より前へ戻すときは controller も戻す。

`split_proposed` を知らない版の controller へ戻すときは、先にその記録を退避する (旧版は未知の state の記録を読めない)。
終端状態なので、退避しても進行中の処理は失われない:

```bash
cd "<data_directory>/production/runs"
mkdir -p ../runs-split-proposed
grep -l '"state": *"split_proposed"' -- *.json | xargs -I{} mv {} ../runs-split-proposed/
```

`split_proposed` を出す前の runner image (この変更より前の digest) へ戻すときは、controller も同じ時点に戻す。

### 期間予算と消費の表示 (`budgets`・`controller cost`)

config.json の `budgets` で、日次・月次の上限 (USD) を全体とリポジトリごとに置ける。

```json
"budgets": { "daily_usd": 20, "monthly_usd": 300, "per_repository": { "owner/repo": { "daily_usd": 8 } }, "automation": { "daily_usd": 5 } }
```

`automation` の上限は automation の Issue の run (RunRecord の `origin.kind` が `automation`) だけを数え、全体・リポジトリの上限と
一緒に効く。automation は、起動を決める前 (fire 記録を書く前) と、作った Issue の dispatch の前の両方で上限を確かめる。
起動を決める前の確認では、終わっていない RunRecord の無い仕事 (進行中の fire と、作ったがまだ dispatch していない automation の Issue。
終わった run しか無い open の Issue も、次の run を予算に数えるため含む)
と同じ tick で先に起動を決めたものを、その automation の1 run の予算 (`limits.max_usd`、無ければリポジトリの `max_usd`) で予約として数える。
これが無いと automation は起動しない ([automation](#automation-定時base-の-ci-失敗からの起動))。

- 期間は UTC の暦日と暦月。run は **dispatch した時刻** (`started_at`) の日・月に、その run の全体 (retry を含む全 execution) が
  計上される。終わっていない run は、まだ使える額 (タスク予算 − `consumed_usd`) を予約として数える。期間をまたいで動く run の
  支出は dispatch した期間に入り、その期間が dispatch の時点で予約済みである。run がいつまで使えるかは `max_wall_clock_seconds` で決まる
- dispatch は tick lock の中で、当てはまる上限ごとに「その期間の消費 + 予約 + 新しい run の予算」が上限を超えないかを見る。
  新しい run の予算 (`max_usd`) は期間の残りで頭打ちにし、run request と RunRecord の `task_limits` に固定する。
  残りが 0.5 USD 未満 (run の予算がそれより小さいときはその予算未満) なら dispatch しない
- 上限で止まった Issue はラベルを変えず、コメントもしない。期間が変われば次の tick で自動で dispatch される。
  `controller status` に `budget_cap reached: daily` などと出る。`notifications` を設定していれば `budget_cap_reached` を
  Webhook に送る (上限と期間ごとに1回。[通知 (Webhook)](#通知-webhook))
- follow-up run も同じ上限で止まる。PR にはコメントせず、レビューは未処理のまま残り、次の polling で判断し直す
- 期限の来た `retry_wait` は上限で止めない。retry が使うのは、その run が dispatch の時に予約したタスク予算の残りだけである
- リポジトリの `.aidd/autopilot.json` の `budgets` は、そのリポジトリの上限を狭めることだけができる (下の表)
- 計上は `consumed_usd` による。result を残さずに終わった execution (起動の失敗、緊急停止、読めない result) の支出は数えられない

```bash
bin/aidd-autopilot controller cost [--since <ISO 日付 | 7d | 12h>] [--until <ISO 日付>] [--by repository|day|month] [--json]
```

- 既定: 今の UTC の月の初めから現在まで、日ごと。dispatch の時刻が `[since, until)` に入る run を、上限と同じ計上のしかたで集計する
  (日ごとの行は、その日の日次上限が数えた額と一致する)。行ごとに run 数、消費額、予約を出す
- `report` は最後の状態変更の時刻で run を選ぶ (結果の振り返り用) ため、費用の欄は `cost` と一致しないことがある
- 読むだけで、tick lock を取らず、読めない RunRecord も隔離しない (stderr に出す)

### 集計レポート (`controller report`)

```bash
bin/aidd-autopilot controller report --since <ISO 日付 | 7d | 12h> [--until <ISO 日付>] [--format markdown|json]
```

- 対象: 本番の RunRecord のうち、最後の状態変更が `[since, until)` に入る run。`--until` の既定は現在時刻、
  `--format` の既定は `markdown`。時差のない日付は UTC として読む
- 集計: 状態別の件数、blocked / failed の `failure_code` の分布 (検証済み result のない blocked は
  `controller_blocked`)、消費額 (`consumed_usd`) の合計とリポジトリ別、retry の回数、verify の試行回数の分布と
  `verification_failed` の件数、needs-info の run 数と Issue 数、review 指摘の fixed / deferred / rejected の件数と割合、
  phase ごとの所要時間、`egress_denied_count` の合計 (記録のある run だけ)
- phase ごとの所要時間は、終了済み run の `events.ndjson` から取る。controller が result を取り込むときと同じ
  manifest・digest・サイズの検査 (上限も ingest と同じ `max_bundle_bytes` などの設定値) に通った artifact directory から
  だけ読み、通らない run は「events を読めなかった run」に数える。検査では branch bundle を含む全ファイルを読んでハッシュを
  取るので、run ごとの読み込み量は ingest と同程度になる。events を持たない execution (retry になった実行など) は飛ばす。
  phase ごとの費用は workflow が記録していないので出さない
- 出力に含めるのは数値、コード、リポジトリ名、Issue 番号、run ID だけである。Issue 本文・コメント・PR 本文・
  rationale・コード・block の文面・秘密は含めない。形式に合わない文字列は `invalid_code` や `(invalid)` に置き換える
- 読むだけで、tick lock を取らず、読めない RunRecord も隔離しない (stderr に出す)
- 改善案を出すのは aidd の `eval` の役割で、このコマンドは集計だけを行う。Issue の自動起票はしない

`prune` は RunRecord と artifact を削除するので、集計が必要な期間は prune の前に `report` を取っておく
(例: 週次で `report --since 7d --format json` を保存してから `prune --older-than 30`)。

### 保持期間 (`controller prune`)

```bash
bin/aidd-autopilot controller prune --older-than <日数> [--dry-run]
```

- 対象: 終了済み (`succeeded` / `needs_info` / `blocked` / `failed`) で、最後の状態変更が日数より古い run
- 全 execution (retry を含む) の artifact と workspace の directory、run lock の file と worker のログを削除し、最後に RunRecord を削除する。
  途中で失敗しても RunRecord が残るので、次の prune が続きを行う。tick lock を取って行う
- 残すもの: 未完了の run、pending notice のある run、停止 marker、読めない RunRecord、今の UTC の月に dispatch した run
  (期間予算は残っている RunRecord から消費を数えるため、消すとその月・日の消費が減ってしまう。リポジトリの
  `.aidd/autopilot.json` の月次上限は prune から見えないので、ホストの `budgets` の有無にかかわらず月の分を残す)。
  残した件数は出力の `kept_budget_period`
- 通知の記録 (`notifications/sent/` と `failures.jsonl`) も cutoff より古いものを消す (出力の `notifications`)
- 終わった automation の fire 記録 (`issue_created`・`skipped`・`stopped`・`failed`) で cutoff より古いものを、その artifact
  (`limits.json`)・固定コピー・run lock・ログと一緒に消す (出力の `fires`)。進行中の fire は消さない。fire は支出しないので月では残さない
- follow-up の台帳は、PR が閉じて cutoff より古くなったものだけを消す (出力の `ledgers`)。open の PR の台帳は消さない
- 件数を JSON で出す。`--dry-run` は削除せずに候補を出す。2回目の実行は何も削除しない
- 削除した run は `report` に出なくなる。先に `report` を取る (前節)

### 認証情報の失効 (drill)

- モデル token を回転しても、起動済みの run は止まらない (token は起動時に1回だけ渡されるため)。
  進行中の run を遮断するには `controller stop` を使う
- runner token は publish の直前に発行する。発行できない、または publish stage が終わる前に切れる token
  しか得られなければ、その run は push せずに止まる。別の credential には切り替えない
- App の秘密鍵を作り直すと、古い鍵では controller も runner も token を発行できなくなる
- runner token は publish のあとに失効させる。失効に失敗しても最長1時間で切れる

## 設定項目 (config.json)

| キー | デフォルト | 説明 |
|------|-----------|------|
| repositories | (必須) | 監視対象リポジトリの配列 |
| repository_workspaces | (必須) | 各 repository と基準 checkout 絶対パスの対応。origin を照合し、run ごとに固定コピーを作る |
| repository_model_data_policies | (必須) | 各 repository の `classification`・`approved_by`・`approved_on` (`YYYY-MM-DD`)。repository と過不足なく1対1で対応させる。release gate はこれが無い repository を dispatch しない |
| github_app.app_id | (必須) | GitHub App の App ID (正の整数)。作り方は [GitHub App](#github-app) |
| github_app.private_key_path | (必須) | App の秘密鍵 (RSA、PEM) の絶対パス。controller の利用者が所有し、mode 0600 か 0400 の通常ファイル (symlink 不可)。読み込み時は絶対パスだけを確かめ、中身は release gate と最初の token 発行で検査する |
| github_app.installations | (必須) | owner ごとの installation id。`repositories` の owner と過不足なく対応させる |
| runner_model_token | (必須) | runner 専用のモデル credential。agent stage にだけ stdin で渡す |
| runner_model_auth_mode | (必須) | `oauth` または `api_key` |
| container_runtime | (必須) | 実行可能ファイルの絶対パス。起動時に symlink を解決し、canonical path を固定する。実行は canonical path で行い、argv0 には宣言したパスの basename（例: `docker`）を渡す（OrbStack の `docker-tools` は argv0 で動作を分岐するため） |
| runner_image | (必須) | `sha256:<64 hex>` のローカル immutable image ID、または `name@sha256:<64 hex>` の registry digest |
| proxy_image | (必須) | `sha256:<64 hex>` のローカル immutable image ID、または `name@sha256:<64 hex>` の registry digest |
| data_directory | (必須) | controller state / artifact の絶対パス。owner-only |
| egress | allowlist | `allowlist` のみ production dispatch で許可する。`open` は parse では受理するが、runtime は常に allowlist で動き、release gate は open を拒否する |
| allow_open_egress | false | `egress: "open"` を書くときに `true` が必要。意味は上の egress と同じ |
| egress_allowlist | `{}` | stage ごとの追加ドメイン `{"deps": [], "agent": [], "publish": []}`。既定の許可先に加えて効く。照合は宛先のドメイン名で行い、逆引きはしない |
| container_cpus | 2 | stage のコンテナの CPU 上限 (docker `--cpus`) |
| container_memory | 4g | stage のコンテナのメモリ上限 (docker `--memory`。swap は同値) |
| container_pids_limit | 512 | stage のコンテナのプロセス数上限 (docker `--pids-limit`) |
| workspace_size | 2g | workspace volume (tmpfs) の大きさ。ディスクの上限として効く |
| tmp_size | 512m | 各 stage の `/tmp`・HOME の tmpfs の大きさ |
| output_size | 256m | output volume (tmpfs、root 0700) の大きさ |
| max_artifact_bytes | 67108864 | ingest が受け付ける成果物の総量 (byte) |
| max_artifact_files | 2000 | ingest が受け付ける成果物のファイル数 |
| ingest_timeout_seconds | 120 | ingest stage の時間上限 |
| max_wall_clock_seconds | 7200 | タスクの実行時間上限。agent stage はこれに猶予を足した時間で host が kill する |
| max_usd_per_task | 10 | タスクあたりのトークン予算 (USD) |
| max_attempts | 2 | runner の総試行回数。既定値は初回 + rate-limit 再試行1回 |
| max_concurrent_runs | 1 | 同時に枠を使える run の数 (全リポジトリ合計)。2 以上のとき、dispatch のたびに、この数 × 1 run の上限 (stage の `container_cpus`・`container_memory` + proxy 1 CPU・256 MiB + holder 2つ 0.1 CPU・64 MiB ずつ) が `docker info` の CPU 数・メモリを超えないことを確かめ、超えれば dispatch を拒否する。1 のときは検査しない (`--cpus`・`--memory` は上限で予約ではないため、今まで1件を動かせていたホストを止めない)。同時に使う予算の上限は この数 × `max_usd_per_task` になる |
| follow_up.review | true | `false` で、変更を求めるレビューでの follow-up run を止める ([PR のレビューへの追従](#pr-のレビューへの追従-follow-up-run)) |
| follow_up.ci | true | `false` で、PR の先頭の GitHub Actions の失敗での follow-up run を止める |
| follow_up.max_runs_per_pull_request | 3 | PR ごとの follow-up run の回数の上限 |
| follow_up.max_usd_per_pull_request | `max_usd_per_task` | PR ごとの follow-up run の予算の合計 (USD)。1 run の予算は、タスクの上限と残りの小さい方 |
| follow_up.max_consecutive_failures | 2 | follow-up run が続けて止まった・失敗した回数の上限 |
| follow_up.poll_interval_seconds | 300 | PR ごとにレビューを読む間隔 |
| knowledge_proposals | false | `true` で知見の提案 (リポジトリの `knowledge.enabled` と両方が要る) を有効にする。詳細は [知見の提案 (knowledge)](#知見の提案-knowledge) |
| budgets | (なし) | 期間の上限 (USD、UTC)。`daily_usd`・`monthly_usd` は全 run の合計、`per_repository.<owner/repo>.daily_usd`・`.monthly_usd` はそのリポジトリの run の合計、`automation.daily_usd`・`.monthly_usd` は automation の Issue の run の合計 (これが無いと automation は起動しない)。`per_repository` に書けるのは `repositories` にあるものだけ。詳細は [期間予算](#期間予算と消費の表示-budgetscontroller-cost) |
| automation_max_fires_per_hour | 4 | 1つの automation が宣言できる1時間あたりの起動回数の上限 (1〜12) |
| automation_max_concurrent | 2 | 1つの automation が宣言できる同時実行数の上限 (1〜5) |
| catch_up_window_minutes | 60 | schedule の予定時刻をどれだけ遅れて起動してよいか (分、1〜1440)。これより古い予定時刻は `stale_slot` として捨てる |
| notifications.webhook_url_file | (なし) | Webhook の URL を1行で置いたファイルの絶対パス。書くと通知が有効になる。controller の利用者が所有し、mode 0600 か 0400 の通常ファイル (symlink 不可)。読み込み時は絶対パスだけを確かめ、中身は送信のときに検査する。詳細は [通知 (Webhook)](#通知-webhook) |
| notifications.events | 全イベント | 送るイベントの配列 (`needs_info`・`blocked`・`pull_request_created`・`split_proposed`・`emergency_stop`・`emergency_resume`・`budget_cap_reached`・`automation_discarded`)。書くと、その種類だけを送る |

## リポジトリ設定 (.aidd/autopilot.json)

対象リポジトリの **default branch** に `.aidd/autopilot.json` を置くと、そのリポジトリの作業の起点・PR の base と、
タスクの予算を宣言できる。controller は tick ごとに GitHub の Contents API で default branch の版だけを読む
(作業ブランチや PR の中で書き換えても、その run には効かない)。ファイルが無いリポジトリは、default branch と
config.json の値で動く。

| キー | 必須 | 説明 |
|------|------|------|
| schema_version | ○ | `1` |
| base_branch | | 作業の起点と PR の base。省略時は default branch。production の ruleset 検査もこの branch を対象にする |
| limits.max_usd | | タスクの予算 (USD)。config.json の `max_usd_per_task` 以下 |
| limits.max_wall_clock_seconds | | タスクの実行時間上限。config.json の `max_wall_clock_seconds` 以下 |
| limits.max_attempts | | runner の総試行回数。config.json の `max_attempts` 以下 |
| limits.max_concurrent_runs | | このリポジトリの run が同時に使える枠の数。config.json の `max_concurrent_runs` 以下 |
| limits.max_usd_by_size | | 規模ごとのタスク予算 (USD)。`{"S": 2, "M": 4, "L": 6}` のように一部だけでもよい。各値は実効の `max_usd` (`limits.max_usd`、省略時は config.json の `max_usd_per_task`) 以下。triage の後に規模 (`aidd:size-*` ラベル、無ければ triage の判定) が決まった時点で、残予算を「今の残予算」と「その規模の予算 − それまでの消費額」の小さい方にする。この時点で規模の予算を使い切っていれば `budget_exceeded` で blocked。retry でもタスク全体の消費額を差し引いて効く |
| budgets.daily_usd / budgets.monthly_usd | | このリポジトリの日次・月次の上限 (USD、UTC)。config.json の `budgets.per_repository` のこのリポジトリの値と、全体の `budgets.daily_usd` / `monthly_usd` のうち小さい方以下 (超えたら不正、丸めない)。省略した期間は config.json のリポジトリの値。全体の上限はこれとは別にいつも効く。config.json に `budgets` が無くても、この値は dispatch で効く |
| setup.commands | | deps stage で順に実行するコマンド (文字列の配列、最大20件、各1000文字以内、制御文字は不可)。`sh -c` で repository の中で動く。省略時は lockfile の既定 (下記)。配列を書くと既定の `npm ci` は実行されない |
| setup.allow_install_scripts | | `true` で npm の install script を動かす。既定は `false` (`npm_config_ignore_scripts=true` を deps stage に渡す) |
| setup.timeout_seconds | | deps stage の実行時間上限。既定 900。900 を超える値は不正 |
| verify.commands | | ハーネス検証のコマンド (文字列の配列、1〜20件、各1000文字以内、制御文字は不可)。例: `["npm run lint", "npm run typecheck", "npm test"]`。`verify` を書くなら必須 |
| follow_up.review | | `false` でこのリポジトリの follow-up run を止める |
| follow_up.ci | | `false` でこのリポジトリの CI の失敗での follow-up run を止める |
| follow_up.max_runs_per_pull_request | | config.json の値以下 |
| follow_up.max_usd_per_pull_request | | config.json の値以下 |
| follow_up.max_consecutive_failures | | config.json の値以下 |
| verify.timeout_seconds | | ハーネス検証のコマンド1件ごとの実行時間上限。既定 900。900 を超える値は不正。残りの実行時間がこれより短ければ、そちらで打ち切る |
| automations | | controller が自分で Issue を作る条件 (最大10件)。各要素は `id` (`^[a-z0-9][a-z0-9-]{0,39}$`、リポジトリ内で一意)、`trigger` (`schedule.cron` か `ci_failure.workflows` のどちらか1つ)、任意の `preflight` (`commands` 1〜5件・各1000文字以内・制御文字不可、`timeout_seconds` 既定120・最大600)、`issue.title_template`・`issue.body_template` (各2000文字まで。差し込めるのは `{{trigger.<名前>}}` だけ)、任意の `limits` (`max_fires_per_hour` 既定1、`max_concurrent` 既定1、`max_usd`)。詳細は [automation](#automation-定時base-の-ci-失敗からの起動) |
| knowledge.enabled | | `true` で、成功した run の知見を知識ファイルへの別 PR として提案する。既定 `false`。config.json の `knowledge_proposals` も `true` のときだけ動く |
| knowledge.paths | | 知識ファイルの置き場 (1〜20件)。`CLAUDE.md`・`AGENTS.md`・`docs/` 配下の `.md` か `docs/<dir>/**`。既定 `["CLAUDE.md", "AGENTS.md"]`。`.claude/`・`.github/`・`.aidd/`・`..`・絶対パスなどは不正 |
| knowledge.max_added_lines | | 1回の提案で足せる行数 (1〜200、既定 40) |
| knowledge.max_bytes | | 1回の提案で足せるバイト数 (1〜16384、既定 4096) |
| knowledge.max_usd | | 知見の phase の予算 (USD)。既定 0.5 (config.json の `max_usd_per_task` の 20% がそれより小さければその値)。20% を超える値は不正 |
| knowledge.max_open_pull_requests | | open の `aidd:knowledge` PR がこの数 (1〜3、既定 1) 以上なら、新しい run は提案しない |
| review_risk.mode | | PR のリスク判定の運用。`shadow` (既定: PR 本文に判定を書くだけ) か `label` (加えて `aidd:risk-low` / `aidd:risk-high` を付ける) |
| review_risk.high_risk_paths | | 変更されたら高リスクとみなすパスのパターン (最大50件、各200文字以内、制御文字・バッククォート・不可視の文字と先頭の `-` は不可)。ingest stage がすべてのコミットに当てる。書式は ingest の自動実行パスと同じ (`dir/**`、完全一致、先頭 `**/` で任意の深さ)。大文字小文字は区別しない |

- `setup` は deps stage だけに効く。秘密は渡さず、network は `config/egress/deps.txt` の依存レジストリだけ。
  runner image には python3・pip・venv と Go (`GOTOOLCHAIN=local`) が入っている
- 依存は deps stage で取得し、agent stage (パッケージの network なし) はそれを使う。`setup` を書いたリポジトリにだけ、次の環境変数が両 stage に入る
  (workspace volume 上、リポジトリの外。`/workspace/cache` は `workspace_size` を消費する)
  - `GOPATH=/workspace/cache/go`、`GOMODCACHE=/workspace/cache/go/pkg/mod`、`GOCACHE=/workspace/cache/go-build`、`GOTMPDIR=/workspace/cache/go-tmp`
  - `PIP_CACHE_DIR=/workspace/cache/pip`
  - `PATH` の末尾に `/workspace/repo/.venv/bin`。Python の venv は **リポジトリ直下の `.venv`** に作る (`python3 -m venv .venv`)
  - agent stage だけ `GOPROXY=off`。足りない module は proxy に出ず、すぐ失敗する
- `.venv/` は deps stage が `.git/info/exclude` に書くため、agent の commit に入らない。ほかの生成物は commit されうる
- workflow は、レビューのあとに作業ツリーが clean でないと `workspace_not_ready` で止める。未追跡の生成物 (例: `go build ./...` がリポジトリ直下に残すバイナリ) は、
  setup の側か検証コマンドの側で避ける (`go vet ./...` や `go test ./...` は残さない)
- 注意: Go の test バイナリは `GOTMPDIR` (workspace 上) で実行される。`/tmp` は noexec のため。workspace volume の exec 可否は実 Docker で未確認
- `setup.commands` は任意のコードを動かす。default branch の版だけを読み、PR からは変えられないが、
  書いた人が信頼できるリポジトリだけで使う。`allow_install_scripts` は npm の lifecycle script だけを止める。
  pip の sdist の build は止まらない
- `setup` を書かないリポジトリは、今と同じく lockfile があれば `npm ci --ignore-scripts` を実行する
- 未知のキー、config.json の値を超える limits と budgets、`max_usd` を超える `max_usd_by_size`、不正な branch 名、`setup.timeout_seconds`・`verify.timeout_seconds` の host 上限超え、
  64 KiB を超えるファイル、通常のファイル以外は不正とし、そのリポジトリの Issue を理由つきで `aidd:blocked` にする。
  default branch で直してから `aidd:run` を付け直す
- 使った設定の blob sha と base branch は RunRecord の `repository_config` に残る。解決した `setup`・`verify`・`review_risk` は run request
  (RunRecord の `request`) に残る。retry は読み直さない
- 解決した `max_usd_by_size` は run request の `limits.max_usd_by_size` と RunRecord の `task_limits` に固定される。
  request の契約が増えたので、これを使う controller に更新するときも runner image を作り直す
- この機能から run request に `workspace.base_branch` が加わった。runner も request を検証するため、
  **controller を更新するときは `scripts/build-image.sh` で runner image を作り直し、config.json の digest も更新する**
  `setup` と `verify` を足したあとも同じ。

### ハーネス検証 (verify.commands)

`verify.commands` を書いたリポジトリでは、実装のあとの検証をモデルに任せず、workflow 自身が実行する。

- 実行場所は agent stage。workflow (uid 10001) が `sh -c <command>` を子プロセスとして、リポジトリの中で宣言順に動かす。
  環境は agent stage が workflow に渡すもの (`setup` のキャッシュ変数を含む) と `CI=true` で、コマンドの環境変数に model token は入らない。
  ただしコマンドは workflow と同じ uid で動くため、`/proc/<workflow の pid>/environ` (起動時の環境の写し) から token を読める。
  これはモデルの Bash がもともとできることと同じである。stdin は空、network は agent stage と同じ (モデル API だけ)。
  モデルはもともと同じ stage で任意のリポジトリのコードを動かせるため、新しい露出は増えない
- 最初に 0 以外で終わったコマンド (時間切れを含む) で止める。そのコマンドの出力の末尾 8 KiB (ANSI エスケープと制御文字を除き、
  ツール呼び出しの記法を無害化したもの) を、信頼しないデータとして修正フェーズ (implement のプロンプト) に渡し、全コマンドを最初から
  実行し直す。実行は最大3回 (今の verify の上限と同じ)
- 全コマンドが 0 で終わらない限り PR を作らない (`verification_failed` で `aidd:blocked`)。モデルの判定より優先する。
  宣言したリポジトリでは、モデルによる verify フェーズは動かない
- レビューのフェーズがコミットした場合は、そのコミットでもう一度だけ実行し、失敗すれば PR を作らない
- 実行時間はモデルの費用に数えないが、タスクの `max_wall_clock_seconds` は消費する。残りが無いとき、または残り時間で短くした timeout でコマンドが打ち切られたときは、修正フェーズに入らず `verification_wall_clock_exhausted` で止める。
  出力の末尾が 2 秒たっても閉じない (setsid した孫プロセスが握っている) 場合は、待たずに結果を返す
- 結果は成果物 `harness_verification` に残る (試行ごとに、コマンド・終了コード・時間切れか・所要時間)。出力は成果物にも PR にも残さない
- controller は PR 本文の末尾に固定書式の「## 検証」節を書く。宣言したコマンドと結果を、run request と `harness_verification` から組み立てる。
  `harness_verification` が宣言と合わない、または最後の実行が全コマンド成功でなければ、run の結果が succeeded でも PR を作らずに止める
- `verify` を書かないリポジトリは、今までどおりモデルが検証を判定する。PR 本文の「## 検証」節には、ハーネス検証が宣言されていないことを書く
- コマンドは作業ツリーを書き換えないこと。未追跡の生成物が残ると、レビュー後の clean 検査で `workspace_not_ready` になる

### リスク判定 (review_risk)

人のレビューを速くするための振り分けだけを行う。**承認 (approve)・自動マージ・レビュアーの自動割り当ては行わない** (割り当ては CODEOWNERS に任せる)。

- review とハーネスの再実行のあとの `risk` フェーズで、モデルが aidd `autonomous-review` の「リスク別の最終判定」にある高リスク領域 (runner image に vendor した
  SKILL.md から読む) を作業ブランチに当て、`low` / `high`・理由・人が確認すべき観点を返す。出力は schema で検査する
  (理由・観点は各1〜10件、1行、300 / 200 文字以内、ツール呼び出しの記法・bidi 制御文字・ゼロ幅文字は不可)
- `risk` フェーズは読み取り専用。claude には Write・Edit・Skill・Agent を渡さない (Bash は `git diff` のために残る)。本当の防御は workflow の検査で、
  フェーズの前後で HEAD と作業ツリーを比べ、コミットや未コミットの変更があれば `risk_phase_modified_workspace` で run を止め、PR を作らない
  (レビューもハーネス検証も通っていない変更が PR に入るのを防ぐため)。これは「判定の失敗で run を止めない」の唯一の例外
- 変更パスの照合はモデルの外で行う。ingest stage が、ブランチの**すべてのコミット**が触れたパスを `.aidd/autopilot.json` (常に高リスク) と
  固定した `review_risk.high_risk_paths` に照らし、一致した規則を報告する。runner の親がそれを `result.json` の `risk_path_matches` に書く
  (agent が書いた同名の値は捨てる。ingest の報告にこの欄が無ければ書かず、controller は高リスクとして扱う)。controller はこの値と、モデルの判定だけで判定を決める。agent stage の workflow も同じ照合を成果物 `review_risk` に
  残すが、参考情報で判定には使わない
- 方針は run request (controller が default branch から読んで固定したもの) からだけ取る。作業ブランチで `.aidd/autopilot.json` を書き換えても判定には効かない
  (ingest はこのファイルの変更をそもそも拒否する)
- controller は PR 本文の「## 検証」の後に固定書式の「## リスク判定」節 (判定・運用・モデルの理由・ingest が一致を見た規則・「### 確認観点」のチェックリスト) を書く。
  次のどれかなら高リスク: ingest の一致がある、ingest の結果が無いか固定した方針の外の規則を含む、モデルが `high`、成果物が無い・読めない・schema に合わない。
  理由は区分だけを書く。モデルの文の `<` は無害化し、不可視の文字は除く
- 判定は振り分けのためだけなので、`risk` フェーズの失敗 (モデル・不正な出力・予算) では run を止めない。成果物 `review_risk_error` に区分を残し、高リスクとして扱う。
  タスクの実行時間の残りが 60 秒未満なら `risk` フェーズを飛ばし (`risk_skipped_time`)、同じく高リスクとして扱う。
  始めた場合もモデルは締め切りの 15 秒前に止め、止めたら `risk_time_exhausted` を残して高リスクとして扱う
- `label` モードでは、PR を作ったあと Issue を done にする前に、controller がラベルを付ける。付けるのは `aidd:risk-low` / `aidd:risk-high` だけで、
  リポジトリに無ければ作る (作成・付与とも繰り返しても同じ結果)。必要な権限は既存の Issues write だけ。
  **ラベルの作成・付与が失敗した場合は「止めない」の対象外**で、PR は開いたまま Issue は done にならず、次の tick の reconcile でやり直す
- `risk` フェーズはモデルを1回多く呼ぶ (上限 40 turn)。費用はタスクの予算に数える

### 知見の提案 (knowledge)

run は毎回まっさらな状態で始まる。前の run で分かったこと (落とし穴、繰り返し指摘されたこと) は、対象リポジトリの
知識ファイル (`CLAUDE.md`・`AGENTS.md`・`docs/`) に、人のレビューを通した PR として入れる。リポジトリの外には貯めない。
設計は `docs/superpowers/specs/2026-11-30-knowledge-proposals-design.md`。

- 有効にする条件: リポジトリの `knowledge.enabled` と config.json の `knowledge_proposals` の両方が `true`。
  dispatch の時点でそのリポジトリの open の `aidd:knowledge` PR が `knowledge.max_open_pull_requests` 以上なら、その run は提案しない。
  設定は run request の `knowledge` に固定され、retry も同じ値を使う
- いつ動くか: Issue の run が `succeeded` になる直前 (review の後) だけ。`needs_info`・`blocked`・`split_proposed` では動かない。
  shadow mode では動かない
- 抽出: workflow は aidd の `aidd:knowledge-proposal` を1回起動させ、その JSON (`proposals` と `summary`) を検査する。
  何を知見とするかは aidd が持つ。この phase のモデルは読むツール (Read・Glob・Grep・Skill) しか使えず、ファイルの編集も
  commit もできない。予算は run の残りと `knowledge.max_usd` の小さい方。時間は、run の締め切り (`max_wall_clock_seconds` から
  結果の余白 30 秒を引いた時刻) まで 180 秒未満なら起動せず `time_insufficient`、起動したらモデルを締め切りの 30 秒前に止める
  (`time_exhausted`)。知見の phase が agent stage を時間切れにして作業の結果を失わせないため
- 書き込み: 提案の置き場・根拠の id・量の上限を検査し、aidd の見出しの規則で base commit の知識ファイルに追記して、
  `aidd/<作業の branch>-knowledge` に commit する。作業の branch とは別の、base commit から作る branch で、作業の branch と HEAD は変えない。
  提案0件・検査に通らない・予算不足・モデルの失敗はどれも、成果物 `knowledge_skipped` に理由を残すだけで、作業の結果は変えない
- 検査: ingest は知見の branch の thin bundle (`knowledge.bundle`) を、作業の branch を検証した同じリポジトリで検査する。
  `base..tip` のどの commit も `knowledge.paths` に合う通常の `.md` ファイルへの追記だけで (行の削除・ファイルの削除・rename・symlink・
  自動実行される path は拒否。後の commit で戻した削除も拒否)、足した行とバイトが上限以内であること。末尾に改行の無い知識ファイルには
  追記できないので、workflow はその提案を `no_final_newline` で飛ばす。外れたら知見の branch だけを捨て (`knowledge_rejected`)、
  作業の branch はそのまま publish する
- publish: publish stage が作業の branch、続けて知見の branch を同じ runner token で push する。知見の push は stage の時間上限から
  余裕 30 秒を引いた残りの中でだけ動き、残りが足りなければ飛ばす (`knowledge_rejected: publish-failed:timeout`)。知見の push の失敗は作業の結果を変えない
- PR: controller は作業の PR を作ったあと、`markDone` の前に知見の PR (`知見: #<番号>`、ラベル `aidd:knowledge`) を作る。
  本文は固定の書式で、冒頭に「この PR は次の run から読まれる指示を変えます。自動ではマージされません。…」を置き、元の Issue と
  作業の PR、変更したファイルと行数 (ingest が数えたもの) を書く。モデルの要約は 2000 文字に切り、`@` をメンションとして効かない形にし、
  `<` を無害化して引用にする。知見の PR の作成に失敗したら、作業の PR に一度だけコメントで知らせ、run は `succeeded` にする
- `controller status` は `knowledge_proposals` が `true` のとき、リポジトリごとの open の `aidd:knowledge` PR の数を表示する。
  緊急停止の出力 (`runs[]`) は、提案できた run に `knowledge_branch` を出す (停止の前に push 済みのことがある)
- 作業の PR が `knowledge.paths` の知識ファイルに触れている場合 (ingest が数える)、controller は作業の PR 本文の末尾に
  「この PR は知識ファイル (<path>) を変更しています。次の run からの指示が変わります」を足す。拒否はしない
- 人のレビュー: autopilot は approve もマージもしない。知見の PR の base は作業の PR と同じ base branch で、release gate が
  「PR 必須」の ruleset を確かめている。**base branch の ruleset で必須の承認数を 1 以上にすること** (release gate は承認数までは見ない)
- 次の run で効く経路: agent stage の Claude Code は workspace を cwd にし、project の設定の読み込みを止めていないので、
  マージされた `CLAUDE.md`・`AGENTS.md` を読む
- controller の GitHub App の権限は今のまま (Pull requests・Issues の Read and write でラベルとコメントを付ける)

## 実行の境界 (staged runner)

1回の run は、用途の違う stage の使い捨てコンテナを順に動かす。run ごとに network・proxy・
workspace volume・output volume を別に作る。run の終了 (正常・異常・時間切れ) のあとに、
run の label が付いたものを全部削除し、残数が 0 であることを確かめる。

| stage | network | 資格情報 | 役割 |
|---|---|---|---|
| seed | なし | なし | 準備済みの base bundle (read-only) を workspace に展開する |
| deps | 依存レジストリだけ (proxy 経由) | なし | `.aidd/autopilot.json` の `setup.commands` があればそれを順に実行する。無ければ lockfile がある場合だけ `npm ci --ignore-scripts` を実行する |
| agent | モデル API だけ (proxy 経由) | model token (stdin で受け取り、claude の子プロセスにだけ渡す) | workflow を uid 10001 で実行し、結果を output volume に書く。`verify.commands` があれば workflow がここで実行する |
| ingest | なし | なし | output volume を read-only で検査し、検証済みの成果物だけを quarantine に書く |
| publish | GitHub だけ (proxy 経由) | その run の repository だけに効く Contents write の installation token (直前に発行し、stdin で受け取る) | 検証済みの bundle から、要求された branch への1つの refspec だけを push する |

コンテナの制限:

- 各 stage のコンテナは `--read-only`・`--cap-drop ALL`・`no-new-privileges` で動き、CPU・メモリ・
  pids・nofile の上限を HostConfig に持つ。書けるのは、大きさを決めた tmpfs だけである
- 実際に効いた HostConfig は `limits.json` に stage ごとに残す。環境変数 (`Config.Env`) は記録しない

秘密の扱い:

- 秘密は container の env・引数・label・image に入れず、`docker run -i` の stdin で1行の JSON として渡す
- controller の token は、どの container にも渡さない

成果物の検査:

- ingest は network なしで動き、symlink・special file・上限超過・圧縮爆弾・不正な JSON・digest 不一致・
  自動実行されるパス・0 commit を拒否する。host は成果物を展開も実行もしない
- 自動実行されるパスの既定は `packages/runner/src/ingest.ts` の `DEFAULT_AUTO_EXEC_PATHS`。CI・エディタ・git hook・
  Claude Code が人の確認の前に読み込んで実行するもの (`.github/workflows/**`・`.github/actions/**`・`.gitmodules`・
  `**/.envrc`・`.vscode/**`・`.devcontainer/**`・`.devcontainer.json`・`.husky/**`・`.githooks/**`・`.pre-commit-config.yaml`・`lefthook.yml`・
  `.lefthook.yml`・`**/.claude/**`・`**/.mcp.json`) と `.aidd/autopilot.json` を含む。パターンは repository root からの
  path に当てる。`**/` で始まるものはどの深さでも当たる (`packages/x/.claude/settings.json` も拒否する)。サブディレクトリで
  起動した Claude Code や、そこへ入った direnv がその場所の設定を読み込むため。どの commit で触れても、後の commit で
  戻しても拒否する。そのため、これらの変更が要る Issue (`.claude/` の hook・command・skill の追加など) は autopilot では
  処理できない。run は `ingest_rejected: auto-exec-path:<path>` で blocked になるので、人が変更する。読まれるだけの
  `CLAUDE.md`・`AGENTS.md` は、どの深さでも対象外
- 成果物 (`data_directory/production/artifacts/<run-id>/`) は、host が O_NOFOLLOW で読み、digest を照合してから使う

## Egress 制限

各 stage は、独自の squid proxy を経由してだけ外部と通信できる。proxy は run ごと・stage ごとに作り直し、
stage の終了後に削除する。許可リストは proxy の起動時に決まり、別の stage や別の run と混ざらない。
stage の network は `--internal` で、外部への直接の経路は無い。DNS は Docker の内部 DNS だけで、外の名前は引けない。

| stage | 既定の許可先 (`config/egress/`) |
|---|---|
| deps | registry.npmjs.org、registry.yarnpkg.com、pypi.org、files.pythonhosted.org、crates.io、static.crates.io、index.crates.io、proxy.golang.org、sum.golang.org、repo.maven.apache.org、rubygems.org |
| agent | api.anthropic.com |
| publish | github.com、api.github.com |

controller はホストのプロセスで、この proxy を通らない。ホストからの通信先は次のとおり (ホスト側の firewall で絞る場合の一覧):

- `api.github.com`: GitHub App の token の発行、Issue・PR・ruleset・Contents・Actions の読み書き
- `github.com`: run ごとの作業の起点を取る `git fetch` (基準 checkout の origin)
- GitHub Actions の job ログの保存先: CI の follow-up がログの末尾を読むときに、job log の API が redirect する https の host。
  GitHub が決める (確認した時点では `*.blob.core.windows.net`)。GitHub の token は送らない
- 通知を設定していれば、Webhook の URL

- 許可は CONNECT の 443 番だけ。平文の HTTP は拒否する
- IP を直接指定した宛先 (IPv4・IPv6・10進などの省略形を含む) は拒否する。私設網・loopback・
  link-local (metadata の 169.254.169.254 を含む)・CGNAT も拒否する
- 拒否された CONNECT は、stage の終了時に proxy を削除する前に読み出し、run の成果物 `egress-denials.json` に残す。
  記録するのは宛先の host:port、件数、初回と最終の時刻だけ。URL のパス・クエリ・ヘッダーは残さない。
  平文 HTTP の拒否はログに含めない (ログは CONNECT に限る)。宛先の列挙は 50 件まで、件数は全数を数える
- 拒否の件数は `result.json` の `egress_denied_count` と RunRecord の `egress_denied_count` に出る。`controller status` の出力にも含まれる。
- 各 proxy の記録の状態は `logs` に出る: `complete` (全部を読んだ)、`truncated` (読み取りの上限で切れた。読めた部分だけを数えた)、
  `unavailable` (読めなかった)。ログの読み取りが失敗しても stage の結果は変わらない。
- agent の出力は、上限から記録の予約分 (1 ファイル・64 KiB) を引いた値で検査する。記録は必ず成果物に収まる。
  `maxArtifactFiles` が 1 以下、または `maxArtifactBytes` が 64 KiB 以下の設定では runner を作れない。
- stage が失敗した run は、後述の例外を除き `result.json` と denial の記録を残す。失敗の扱いは次のとおり:
  - agent の起動前の失敗 (deps など): `runner_infrastructure` / `retryable_external`。従来どおり再試行の対象になる
  - agent の起動後の永続的な失敗 (ingest・publish など、検証済みの成果物が無いものを含む): 従来どおり即 blocked になる。
    変わったのは 2 点: 結果が `failed` (`failure_code` は `runner_stage_failed`) として残り、拒否の記録も残ること。
    Issue に出る文面は、生の例外ではなく、絶対パスを `[path]` に置き換えた原因 (`Runner stage failed before a result was produced: ...`)
  - 停止 (emergency stop) と container runtime の不在は結果を書かず、従来どおり例外になる
- ドメインの制限だけでは、許可したドメインへの持ち出しは防げない。`api.anthropic.com` には、プロンプトとして
  workspace の内容と Issue 本文が送られる。これはモデル API への外部送信として扱い、
  `repository_model_data_policies` で承認を記録する

## 本番 dispatch の検査

production の `controller tick` は、新規 dispatch と `retry_wait` 再試行の直前に、PR の target branch
(各 repository の解決済み base branch と、各 `retry_wait` run に固定された base branch。この変更より前に
記録された run は `main`) を GitHub から照会する。

- 処理を続ける条件: 適用中の active ruleset に `pull_request` rule がある、または classic branch protection の
  `required_pull_request_reviews` が有効である
- 拒否する条件:
  - ruleset の bypass actor が空でない
  - classic protection が管理者に適用されない、または PR bypass allowance が空でない
  - target branch や rule が無い
  - API を権限不足・通信障害などで確認できない (fail closed で dispatch を止める)

同じ検査の中で、`max_concurrent_runs` が 2 以上なら、その数 × 1 run の資源上限が `docker info` の CPU 数・メモリに収まることも確かめる
(収まらなければ、超えた値と変えるべきキーを示して dispatch を拒否する)。

起動済みの run の引き継ぎ (worker が死んだ run の reconciliation) と terminal runner cleanup は、この gate より前に引き続き実行する。
worker の無い `queued` の run は、gate を全部通った後にだけ launch する。
`bin/aidd-autopilot doctor` は同じ gate を同じ関数で、最初の拒否で止まらずに全部検査する。

## プラグインの pin を上げる

runner image に入る aidd と superpowers は、固定 commit を `image/vendor/` に vendoring している。
Dockerfile の marketplace pull は使わない。pin は `image/vendor/LOCK.json` が持つ。

```bash
scripts/update-vendor.sh <name> <40桁の commit SHA>   # name は aidd または superpowers
scripts/build-image.sh                                # LOCK.json と vendor の検査を通し、image を再ビルド
```

- 指定できるのは完全な commit SHA だけ。tag、branch、短い SHA は拒否する。repository は LOCK.json の
  URL を使い、引数では変えられない
- 更新スクリプトは clone した commit を raw blob のまま書き出し、Git tree を `build-image.sh` と同じ方法で
  計算する。commit object (`image/vendor/provenance/<name>.commit`) と LOCK.json (commit / git_tree / version)
  を、tree が一致した後にだけ差し替える。どこかが一致しなければ前の状態に戻して終了コード1
- `image/vendor` と LOCK.json を手で編集しない。手で直すと `build-image.sh` が不一致で止まる

上げる前に確認すること:

- 新しい版の `.claude-plugin/plugin.json` の `dependencies`。依存する superpowers の版が上がったら、
  superpowers も同じ手順で上げる
- `packages/workflow-aidd` (prompts、src、test) が参照する `aidd:<name>` と `superpowers:<name>` が、
  新しい vendor tree の skill / command / agent に存在すること。これは
  `tests/e2e/workflow-references.test.ts` が検査する (`npm run test:e2e`)。
  参照を直したら、このテストが通ることを確かめる
- 実 Docker の境界試験 (`npm run test:docker`) を、再ビルドした image で通すこと

### 中断した更新の復旧

更新が強制終了 (SIGKILL など trap できない終了) で途中で止まると、`image/vendor` と LOCK.json が
新旧混在になることがある。この状態では `build-image.sh` が不一致で止まる (中断状態の各段階が拒否されることと、
次の復旧で元の pin に戻ることは `tests/e2e/update-vendor-interrupt.test.ts` が検査する)。
次のコマンドで作業前の状態に戻す (`image/vendor` 以外の未コミット変更は触らない):

```bash
git restore --source=HEAD --staged --worktree -- image/vendor
git clean -fd -- image/vendor
rm -rf image/.update-vendor.*
```

## テスト

| 種類 | コマンド・ファイル | 備考 |
|---|---|---|
| 通常の試験 (モック、実 git、ローカル) | `npm test`、`npm run typecheck`、`npm run test:e2e` | CI でも動く |
| 実 Docker の境界試験 | `npm run test:docker` | `AIDD_DOCKER_TESTS=1` を立てて実行する。先に `scripts/build-image.sh` で image をビルドしておく |
| 運用試験 (停止・解除・image 検査・データ監査) | `tests/docker/ops-stop.test.ts`、`tests/docker/ops-revoke.test.ts`、`tests/docker/ops-verify-images.test.ts` | 実行の記録は `docs/verification/2026-11-28-assurance-operations-drill.md` |

### 実 Docker の境界試験

- 架空の秘密 (`AIDD_FAKE_SECRET_<乱数>`) と架空のリポジトリだけを使い、実モデルは呼ばない
  (claude は `tests/docker/fixtures/fake-claude` の偽の実行ファイルに差し替える)
- 試験は全部が label の付いたオブジェクトを作り、`afterAll` で残数 0 を確かめる
- 緊急停止の試験は `tests/docker/ops-stop.test.ts` (同一プロセス) と `tests/docker/ops-stop-two-process.test.ts`
  (tick を持つ別プロセスを止める)。認証情報失効の試験は `tests/docker/ops-revoke.test.ts`
- 同時実行の試験は `tests/docker/concurrent-runs.test.ts` (`max_concurrent_runs: 2` で2件が同時に agent stage にいて
  両方 PR まで進む / 2件が動いている間の stop で両方が blocked になり、label の付いた資源が残らない)
- 試験の内容と主張 ID の対応、実行の記録は `docs/verification/2026-11-28-assurance-boundary-docker.md` に残す

`npm run test:docker` は `--no-file-parallelism` で実行し、試験ファイルを1つずつ直列に走らせる。
各 run は Docker の既定 address pool から /24 の network を1つずつ使うため、並列に走らせると pool が枯渇し、
`all predefined address pools have been fully subnetted` で失敗する
(2026-11-28 の記録。vitest 2 では workspace の `fileParallelism: false` は効かない)。

ホストには、空いている pool を十分に残すこと。Docker の `default-address-pools` を広げるか、
他の project の network を整理して、同時に使う network 数の余裕を確保する。

## CI

`.github/workflows/ci.yml` は `pull_request` と `main` への `push` で動く (`workflow_dispatch` で手動実行も可)。

- 実行環境: 2 つの job。`checks` は macos-latest (arm64。launchd の対象と同じ macOS で、tick のロックに BSD の `lockf` を使うため)、`checks-linux` は ubuntu-latest (tick のロックに util-linux の `flock` を使うため)。どちらも Node 22
- 権限: `permissions: contents: read`。secret は使わず、`pull_request_target` も使わない
- action は commit SHA で固定し、末尾のコメントに版を書いている。checkout は `persist-credentials: false`

CI が確かめること:

- `npm run typecheck`
- `npm test` (e2e を含む。`tests/docker` だけを除く)
- `shellcheck scripts/*.sh scripts/lib/*.sh`
- `scripts/check-vendor.sh` (fresh checkout の vendor の検査)。`build-image.sh` と同じ実装で、vendor のファイルの
  削除・追加・変更はすべて失敗になる (`tests/e2e/check-vendor.test.ts`)
- `scripts/check-home-paths.sh` (追跡しているファイルに `/Users/<名前>`・`/home/<名前>`・`-Users-<名前>-` の形が無いこと。名前の後の `/` の有無は問わない)。
  手元でも同じコマンドで実行できる。伏せ字 (`<USER>`・`$USER` など)・`~`・個人でない名前 (`user`・`runner`・image のアカウントなど) は許し、
  pin した upstream の写しである `image/vendor/superpowers` と `image/vendor/aidd` は見ない (aidd は自分のリポジトリで同じ検査をしている)。作業ツリーではなく index (ステージした内容) を読むので、
  手元ではステージしていない変更は見ない。バイナリとシンボリックリンクの参照先も検査し、検査できないときは
  0 ではなく 2 で終わる (`tests/e2e/check-home-paths.test.ts`)

CI が確かめないこと:

- 実 Docker の境界試験 (`npm run test:docker`)。前提は arm64 macOS + OrbStack (ADR 0002) で、
  手元で実行し、結果を `docs/verification/` に記録する。stage container、egress、認証情報の扱いを変える変更では必須
- 実モデルを呼ぶ経路。CI は model API を呼ばず、認証情報も持たない
- image のビルドと、ビルドした image の検査 (`build-image.sh`、`controller verify-images`)

注意:

- controller の unit 試験と e2e は macOS と Ubuntu の両方で CI が確かめる。試験のディレクトリは
  `apps/controller/vitest.config.ts` が `node_modules/.cache` の下に作る。Linux の `/tmp` (1777) は、
  データディレクトリの祖先が group/other から書き込めるという規則で拒否されるため、`/tmp` は使わない
- Linux の Docker 境界試験 (`npm run test:docker`) は、この README の時点では実行していない (amd64 の記録は無い)
- 検査が落ちた PR は、原因を直すまで merge しない。CI の結果は手元の実行の代わりにならない
- main には repository ruleset「main: PR and CI required」がある (2026-11-29 に設定)。main への直接の push・
  force push・削除はできず、変更は PR を通す。マージには job の `checks` の成功が要る。承認者の数は 0
  (ひとりでの運用のため)。ただし bypass に Repository admin ロール (`bypass_mode: always`) があり、管理者は
  これらの規則を越えて push・force push できる。2026-11-30 の履歴の書き換え (#50) はこの bypass で force push した。
  ふだんの変更は管理者も PR を通す。変えるときは Settings → Rules → Rulesets で行い、この節も直す
- このリポジトリは public なので、GitHub-hosted runner (macOS を含む) の実行時間はかからない
