# follow-up run (レビュー指摘と CI 失敗への追従) 設計書

**日付**: 2026-11-30
**status**: approved
**対象 issue**: chun-mura/aidd-autopilot#22 (レビュー指摘)、#23 (CI 失敗)
**前提**: main (5088c70)。#66 (run ごとの worker プロセス、dispatch / advance の分割、run lock) と #63 (GitHub App。controller が installation token を発行し、runner には publish の直前に contents:write の run ごとの token を発行して、publish の後に失効させる) はマージ済み。open の #67 (終端状態 `split_proposed`) と #68 (ハーネス検証 `verify.commands`) がマージされた状態を前提にする。行番号は 042a007 の時点のもの。

## 背景

- autopilot は PR を作ると Issue を `aidd:done` にして終わる (`packages/core/src/controller.ts:440-468`, `markDone`)。その後のレビュー指摘や CI の失敗には反応しない。人が手で直すか、Issue を作り直すしかない。
- 既存のブランチに commit を足す run の種類はない。run の branch は run id を含む新しい名前 (`apps/controller/src/main.ts:299`, `aidd/<owner>-<repo>-issue-<N>-<run_id>`) で、workspace は base branch の先頭から作る (`prepareBaseBundle`, `apps/controller/src/main.ts:194-237`)。
- publish stage は force を使わずに `<tip>:refs/heads/<branch>` を push する (`packages/runner/src/publish.ts`)。force でない push は、remote の先頭が新しい tip の祖先でなければ GitHub が拒否する。つまり push の仕組みはすでに fast-forward だけになっている。
- ingest は `base..tip` の commit がちょうど1つ以上あり、base が tip の祖先であることを確かめる (`packages/runner/src/ingest.ts:400-406`)。commit ごとに自動実行される path (`DEFAULT_AUTO_EXEC_PATHS`, `:39-49`) と symlink を拒否する。
- needs-info の再開は OWNER / MEMBER / COLLABORATOR のコメントだけを信頼する (`packages/adapter-github/src/github-issue-source.ts:156`)。
- workflow には、指摘ごとの fixed / deferred / rejected と根拠を表す `ReviewDisposition` がある (`packages/workflow-aidd/src/review-disposition.ts`)。今は workflow 内部の review phase でだけ使う。

## 目的

- autopilot が作った PR に、信頼できる作者から「変更を要求」のレビューが付いたら、その PR のブランチに修正の commit を足す (#22)。
- autopilot が作った PR の GitHub Actions が失敗したら、同じく修正の commit を足す (#23)。
- PR ごとの回数・予算と、同じ失敗の連続回数に上限を設け、超えたら PR にコメントして止まる。
- コンフリクトは人に回す。force push はしない。
- 緊急停止・cleanup・reconcile・並列実行 (#66) が follow-up run にもそのまま効く。

## 範囲外

- 自動マージ、approve (今後も行わない)。
- force push、rebase、base を取り込む merge commit の自動作成。
- inbound webhook (外部から叩ける入口)。controller は今どおり tick の中で polling する。
- GitHub Actions 以外の CI (他の App の check run、commit status)。読むには controller の App に Checks read・Commit statuses read が要る。所有者の決定 (#23 では Actions read だけを足す) を超えるので、別 Issue にする。
- `split_proposed` (#67) の設計書だけの PR への追従。設計書のレビューは人が分割を決めるための材料で、モデルが直す対象にしない。
- 信頼できる作者の通常のコメント (review ではない issue comment、`COMMENTED` の review)。所有者の決定は「変更を要求」の review だけで起動する。
- main の CI 失敗から Issue を作る仕組み (#27)。

## 決めたこと

### 所有者が決めたこと (再掲)

| 項目 | 決定 |
|---|---|
| 起動 | 自動。ラベルや `/aidd fix` コメントを要求しない |
| レビューの起動条件 | autopilot が作った PR に、OWNER / MEMBER / COLLABORATOR が `CHANGES_REQUESTED` の review を出した |
| CI の起動条件 | autopilot が作った PR の CI が失敗した |
| 上限 | PR ごとの follow-up 回数、PR ごとの合計予算、同じ失敗の連続回数 |
| コンフリクト | 人に回す。PR にコメントし、merge commit を自動で作らない |
| force push | しない。commit を足すだけ |
| 信頼しないデータ | review の本文とコメント、CI ログの末尾は、区切って信頼しないデータとして渡す |
| 権限 | controller の App に actions:read だけを足す。#23 の実装 PR でだけ足す。CI は GitHub Actions だけを対象にする |
| 指摘への返事 | fixed / deferred / rejected を PR に返信する |

### この設計で決めたこと

| 項目 | 決定 | 理由 |
|---|---|---|
| run の種類 | RunRecord と RunRequest に `kind: "follow_up"` と `follow_up` 節を足す。無い記録は今どおり Issue の run (`kind` 省略 = `"issue"`) | 状態機械 (`packages/core/src/state.ts`)、worker、stop、cleanup、prune、retry をそのまま使える。別の記録の種類にすると、それぞれに同じ経路を作り直すことになる |
| 「autopilot が作った PR」の判定 | controller が PR を作って `succeeded` にした時点で、PR ごとの台帳 (下記) を作る。台帳のある PR だけを対象にする。polling では台帳の PR 番号から PR を読み、head が同じリポジトリ、head ref が台帳の branch と一致し、`aidd/` で始まることを確かめる | ラベルや作者名は人が付け替えられる。controller 自身の記録を正にすれば、偽の PR (人が `aidd/` で始まる branch を作った PR など) を拾わない |
| PR ごとの台帳 | `<data_directory>/<mode>/pull-requests/<owner>__<repo>__<number>.json` (0600、tmp に書いてから rename)。中身: `repository`、`number`、`url`、`branch`、`origin_run_id`、`issue_number`、`follow_up_run_ids`、`processed_events`、`notified`、`consecutive_failures`、`halted`、`last_polled_at` | RunRecord は prune で消えるので、回数・処理済みのイベントを RunRecord だけから数えると、prune の後に古いイベントで再び起動しうる。台帳は PR が閉じるまで prune しない |
| 二重起動の防止 (冪等) | イベント id (`review:<review_id>`、`ci:<head_sha>:<workflow_run_id>`) を follow-up の RunRecord の `follow_up.trigger.event_ids` に入れ、台帳の `processed_events` にも足す。dispatch は tick lock の中で、(1) `queued` の RunRecord を保存、(2) 台帳を更新、の順に行う。tick は毎回、台帳に反映されていない follow-up の RunRecord を台帳に足してから判断する | (1) と (2) の間でプロセスが死んでも、次の tick が RunRecord から台帳を直すので、同じイベントで2回起動しない。逆順だと「台帳には処理済み、run は無い」でイベントを失う |
| PR ごとの同時実行 | 終端でない follow-up の RunRecord がある PR には dispatch しない。その間に来たイベントは処理済みにせず、run の終了後に次の follow-up でまとめて扱う | 同じ branch に2つの run が並行して commit を足すと、後の push が fast-forward にならず必ず失敗する |
| 起点 (base の固定) | dispatch の時点で PR の `head.sha` を読み、RunRecord の `follow_up.head_sha` に固定する。workspace は remote の `refs/heads/<PR の branch>` を fetch し、その commit が固定した sha と一致しなければ launch せずに「PR の先頭が動いた」で終える (台帳のイベントは処理済みにしない。次の tick で新しい先頭について判断し直す)。bundle の中身は今どおり `refs/heads/aidd-base` の1つで、その commit が PR の先頭になる。`base_sha` = 固定した head sha | 今の「host が fixed copy を作り、seed はそれだけを取り込む」形を変えずに済む。ingest の `base..tip` がそのまま「この run が足した commit」になり、祖先の検査が fast-forward の検査を兼ねる |
| PR の base branch | dispatch の時点の PR の `base.ref` を `request.workspace.base_branch` に固定する。release gate の ruleset の検査対象に、終端でない follow-up run の base branch を足す (今の `retry_wait` と同じ扱い) | 人が PR の base を付け替えた場合も、検証と ruleset の検査がその base に合う |
| branch | `request.workspace.branch` は既存の PR の branch (台帳の `branch`)。新しい branch を作らない | 所有者の決定 (同じ PR に commit を足す) |
| push | publish stage は今の force でない push をそのまま使う。follow-up のときだけ、push の前に remote の `refs/heads/<branch>` を `git ls-remote` で読み、固定した head sha と一致することを確かめる。一致しなければ push せず、`branch-moved` で失敗にする | force でない push は、人が途中で同じ branch に push していても、新しい tip がその commit を含まなければ GitHub が拒否する。事前の確認は、拒否を待たずに理由を区別して PR に書くため。`--force-with-lease` は lease が合えば非 fast-forward も通すので使わない |
| runner の token | #63 のとおり、publish の直前に repository 単位・contents:write の token を発行し、publish の後に失効させる。follow-up でも同じで、権限を足さない | App の token は branch 単位に絞れない。base branch への push は「PR 必須・bypass actor 空」の ruleset (release gate が確認済み) で防ぐ。publish stage のコードは request の branch 以外に push しない |
| 変更が無い結果 | run-result の `status` に `no_changes` を足す (follow-up のときだけ許す)。bundle と publish を行わず、controller は返事だけを書く。ingest の stage は起動する (下の「実装で変えたこと」) | 指摘が全部 rejected / deferred のときは commit が無いのが正しい。ingest の「commit が0件の succeeded は拒否」は `succeeded` について変えない |
| 変更を求めない作者の review | `author_association` が OWNER / MEMBER / COLLABORATOR 以外、`state` が `CHANGES_REQUESTED` 以外、dismiss 済み、その reviewer の最新の review が `CHANGES_REQUESTED` でない (後で approve した) ものは数えない。対象の review の inline コメントは、同じ review id に属するもので、作者が同じ reviewer のものだけを渡す | 所有者の決定。信頼しない作者のコメントが、信頼できる review に紛れて入らないようにする |
| CI の起動条件 | PR の先頭 sha について、`GET /repos/{o}/{r}/actions/runs?head_sha=<sha>` の run のうち head branch が PR の branch のものが、全部 `completed` になり、1つ以上の `conclusion` が `failure` または `timed_out`。`cancelled`・`skipped`・`action_required` は失敗に数えない。先頭の commit の push から 120 秒たつまで判断しない | CI が始まる前や途中で判断すると、失敗を取りこぼすか、同じ sha で2回起動する。全部終わってからなら、1つの sha で1回にまとまる |
| CI ログ | worker が launch の直前に、失敗した job (各 workflow run の `jobs?filter=latest` で `conclusion` が失敗のもの) のログを `GET /repos/{o}/{r}/actions/jobs/{job_id}/logs` で取る。最大3 job。1 job あたり download は 5 MiB と 30 秒まで (超えたら打ち切り、末尾が取れないことを書く)。整形後に末尾 8 KiB、合計 24 KiB に切る | 下の「信頼しないデータの渡し方」と「CI ログの取得の上限」 |
| 同じ失敗の連続 | 失敗の署名 = 失敗した `<workflow 名>/<job 名>` を並べ替えて連結したものの sha256。CI の follow-up の後の先頭で同じ署名の失敗が続いた回数を `consecutive_failures.ci` に数え、上限 (既定 2) に達したら止まる。follow-up run 自体が `blocked` / `failed` で終わった回数も `consecutive_failures.run` に数え、同じ上限で止まる。成功した follow-up で両方 0 に戻す | 同じ job が直らないまま回り続けるのを、予算の上限より早く止める |
| 上限の既定値 | ホスト config `follow_up`: `max_runs_per_pull_request` 3、`max_usd_per_pull_request` = `max_usd_per_task` と同じ値、`max_consecutive_failures` 2。リポジトリ設定 `.aidd/autopilot.json` の `follow_up` で狭められる (超えたら設定エラー、丸めない)。`follow_up.review` / `follow_up.ci` (boolean、既定 true) で種類ごとに止められる | 他の `limits` と同じ規則 (`packages/core/src/repository-config.ts`)。PR 1つあたりの追加の費用は、最初の run 1回分を超えない |
| 1 run の予算 | follow-up run の `limits.max_usd` = min(タスクの上限、PR の予算の残り)。残り = `max_usd_per_pull_request` − その PR の follow-up run の `consumed_usd` の合計 (終端でない run は予約として `limits.max_usd` を数える) | 合計予算を超えない。#28 の期間の上限が入ったら、そちらでもさらに頭打ちにする |
| 上限に達したとき | 台帳の `halted` に理由と時刻を書き、PR に固定文のコメントを1回だけ書く (冪等キー `follow-up-halted:<PR>:<理由>`)。以後その PR では follow-up を起動しない。止めた状態を戻すコマンドは作らない | 人が引き取ったことがはっきりする。戻す手段は、要るなら運用で台帳を消す (README に書く) |
| コンフリクト | dispatch の前に PR の `mergeable_state` を読む。`dirty` なら follow-up を起動せず、PR に「base とのコンフリクトがあるため、人が解消してください」を書く (冪等キー `follow-up-conflict:<PR>:<head_sha>:<base_sha>`)。`unknown` (GitHub がまだ計算中) なら次の polling で判断する | 所有者の決定。同じ組み合わせで何度もコメントしない |
| polling | tick のゲートを通った後の dispatch の段階で、台帳のある open の PR を、PR ごとに `last_polled_at` から `follow_up.poll_interval_seconds` (既定 300) たったものだけ読む。webhook は入れない | inbound の入口を作らない (所有者の決定)。60 秒ごとの tick で毎回全 PR を読むと API の呼び出しが PR の数に比例して増える。5 分ごとなら、PR 10件で1時間あたり数百回で、installation token の上限 (毎時 5000 回以上) に十分収まる |
| 閉じた PR | polling で `closed` / `merged` を見たら台帳を `closed` にし、以後読まない。prune は `closed` の台帳を `--older-than` を過ぎたら消す | 閉じた PR に follow-up は起動しない |
| 優先順位 (#66) | ① 期限の来た `retry_wait` ② 回答の付いた needs-info ③ follow-up ④ `aidd:run`。リポジトリの上限 (`limits.max_concurrent_runs`) と枠の数え方は #66 のまま | 開いている PR を先に片付けるほうが、新しい PR を増やすより人のレビュー待ちが減る |
| 返事 | 指摘ごとの返事は、inline コメントにはそのスレッドへの返信 (`POST /pulls/{n}/comments/{comment_id}/replies`)、review 本文には PR へのコメント1件にまとめる。各返事は固定書式 (`fixed` / `deferred` / `rejected`、根拠、fixed なら commit sha) で、根拠の文はモデルの出力なので 1000 文字に切り、`@` をメンションとして効かない形にする。冪等キーは `follow-up-reply:<run_id>:<finding_id>` | 所有者の決定。モデルの文字列が GitHub のメンションやリンクとして働かないようにする (既存の blocked のコメントと同じ方針) |
| 失敗の通知先 | follow-up run の `blocked` / `failed` の通知は PR にコメントする。Issue のラベルは変えない (`aidd:done` のまま) | Issue の作業 (PR を作ること) は終わっている。Issue を blocked にすると、Issue の一覧から見た状態が PR の状態と食い違う |
| PR のラベル | follow-up run が終端でない間、PR に `aidd:running` を付け、終わったら外す | 人がレビュー中に、autopilot が同じ PR に commit を足そうとしていることが分かる |

### 採らなかった案

- **ラベル (`aidd:fix`) やコメント (`/aidd fix`) を起動の条件にする**: 所有者が自動に決めた。誤起動は、信頼できる作者の `CHANGES_REQUESTED` に絞ることと、回数・予算の上限で抑える。
- **follow-up のたびに新しい branch と新しい PR を作る**: レビューの文脈が PR ごとに分かれ、人が追えない。
- **base を取り込む merge commit を自動で作る**: コンフリクトの解消は意図の判断を含み、誤ると気づきにくい。所有者の決定で人に回す。
- **webhook で受ける**: 外部から叩ける入口ができ、署名の検証と常駐プロセスが要る。polling の遅れ (最大 5 分 + tick の間隔) は、レビューへの追従には問題にならない。
- **RunRecord だけから回数と処理済みのイベントを数える**: prune で RunRecord が消えると数え直しになり、古い review で再び起動しうる。
- **controller が tick の中でログまで取る**: #66 で tick lock の範囲は短くしてある。ログの取得は数十秒かかりうるので、worker が launch の直前に行う。

## 信頼しないデータの渡し方

- review の本文・inline コメント・CI ログは、作者が信頼できる場合も、信頼しないデータとして扱う。review が外部の文字列 (エラーメッセージ、依存の出力) を引用していることがあり、CI ログには依存やテストの出力など PR の外から来た文字列が混ざるため。
- workflow は今の `<UNTRUSTED_ISSUE_CONTEXT>` (`packages/workflow-aidd/src/workflow.ts:369-377`) と同じ形で、`<UNTRUSTED_REVIEW>` と `<UNTRUSTED_CI_LOG>` の区切りの中に置く。中身にある区切りタグは、#68 のハーネス検証と同じく、大文字小文字・空白・区切り文字の違いを吸収して置き換え、ブロックを早く閉じられないようにする。
- 整形は #68 の `verification-runner` の処理を共通化して使う: ANSI エスケープ・制御文字・zero-width・bidi・BOM・Unicode tag 文字を除き、ツール呼び出しの記法 (#57 の pattern) を無害化する。
- CI ログには、GitHub がマスクしない秘密が出ることがある。整形の後、token の形 (`ghp_`・`gho_`・`ghs_`・`ghu_`・`github_pat_`・`AKIA`・`xox[abp]-`・`-----BEGIN ... PRIVATE KEY-----`・`sk-ant-`) に一致する部分を `[REDACTED]` に置き換える。これは見落としを減らすための処理で、境界ではない。CI ログもモデル API に送るので、`repository_model_data_policies` の承認の対象に CI ログが入ることを README に書く。
- これらのデータは request に入り、RunRecord の `request` に固定される。data directory は今どおり owner だけが読める。

## CI ログの取得の上限

| 上限 | 値 | 理由 |
|---|---|---|
| job の数 | 失敗した job のうち最大 3 (workflow run の作成順、job の開始順) | 原因は最初に落ちた数個の job にあることが多い。数を絞ると request とプロンプトが大きくならない |
| download | 1 job あたり 5 MiB、30 秒。`Range: bytes=-1048576` で末尾 1 MiB を要求し、Range が効かない応答は 5 MiB まで読んで、それを超えたら打ち切る | 巨大なログで worker のメモリと時間を使い切らない |
| 渡す量 | 整形後に 1 job あたり末尾 8 KiB、合計 24 KiB | #68 のハーネス検証の出力 (末尾 8 KiB) とそろえる |
| redirect | ログの URL は GitHub が返す 302 の先を1回だけたどる。https 以外の先、2回目の redirect は拒否する | 取得先を予想外の場所に向けさせない |
| 失敗 | ログが取れなかった job は、job 名と conclusion だけを渡し、「ログを取得できなかった」と書く。run は起動する | ログが無くても、job 名と再現の手順 (verify.commands) で直せることがある |

## 流れ

### 台帳を作る (Issue の run の成功時)

`publishResult` (`packages/core/src/controller.ts:416-468`) で PR を作り、`markDone` の前に台帳を作る。台帳の作成は冪等で、既にあれば何もしない。`markDone` の後に作ると、間でプロセスが死んだ場合に台帳の無い autopilot の PR が残る。

### dispatch (tick lock の中、#66 の `Controller.dispatch`)

1. 台帳を読み、台帳に反映されていない follow-up の RunRecord を足す。
2. 台帳が `halted` でも `closed` でもなく、終端でない follow-up run が無く、`last_polled_at` から間隔がたった PR について、PR・review・(#23 の後は) workflow run を読む。
3. PR が閉じていれば台帳を `closed` にして終わる。head が同じリポジトリでない、head ref が台帳と違う場合は、台帳を `halted` (`head_mismatch`) にして PR にコメントする。
4. 処理済みでない review のイベントと、CI の失敗のイベントを集める。どちらも無ければ `last_polled_at` だけ更新する。
5. `mergeable_state` が `dirty` ならコンフリクトのコメントを書いて終わる。
6. 上限を確かめる (回数、予算の残り、連続失敗)。超えていれば `halted` にしてコメントする。
7. 枠が空いていれば、`kind: "follow_up"` の RunRecord を `queued` で保存し (`follow_up.head_sha`、`base_branch`、イベント id を固定)、台帳を更新する。両方のイベントがあれば1つの run にまとめる。

### worker (`Controller.advance`、`queued` の follow-up run)

1. `queued` → `starting` に進めて保存する。
2. 対象の review の本文と inline コメント、失敗した job のログを読み、request の `follow_up` 節を作る。PR の head が固定した sha から動いていれば、launch せずに run を終え (`superseded`。下記)、台帳のイベントを処理済みから外す。
3. PR に `aidd:running` を付け、launch する。workspace の準備は、base branch の代わりに PR の branch を fetch し、その commit が `follow_up.head_sha` と一致することを確かめてから bundle にする。
4. 以降は今の `launch` → `reconcile` → `collect` と同じ。緊急停止の確認の位置も同じ (launch の直前、各 stage の前、publish の前)。
5. 結果が `succeeded` なら、ingest が検証した branch を publish stage が push する (push の前に remote の先頭を確かめる)。controller は返事を書き、PR の `aidd:running` を外し、台帳の連続失敗を 0 に戻して、run を `succeeded` にする。`markDone` は呼ばない。返事を書く前と `succeeded` にする前に緊急停止を確かめる。
6. 結果が `no_changes` なら、返事だけを書いて `succeeded` にする。
7. `blocked` / `failed` / `needs_info` なら、PR にコメントし、連続失敗を数える。follow-up の `needs_info` は質問を PR にコメントして `blocked` と同じに扱う (PR の上での質問と回答の往復は作らない。人は次のレビューで答えられる)。

`superseded` は新しい状態を足さず、`blocked` を通知なし (`block_reason` に理由を残す) で使う。PR の先頭が動いたのは人の操作によるもので、PR に知らせる必要がない。

### workflow (`packages/workflow-aidd`)

- `request.kind === "follow_up"` のとき、triage と design を飛ばし、`follow-up` phase (新しいプロンプト `follow-up.md`) から始める。`follow-up` phase は信頼しないデータを読み、指摘の一覧 (controller が付けた finding id: `review-<review_id>`、`comment-<comment_id>`、`ci-<job_id>`) ごとに直すかどうかを決め、直すものは TDD で直して commit する。
- その後は今の verify (宣言があれば #68 のハーネス検証、無ければモデルの verify) と review を通す。ハーネス検証が通らなければ `blocked` になり、PR に push しない。controller も Issue の run と同じく `harness_verification` を確かめ、通っていない `succeeded` には返事を書かずに `verification_failed` で止める。
- 成果物に `dispositions` (`ReviewDisposition[]`、`validateDispositions` で、controller が渡した finding id とちょうど一致することを確かめる) と `follow_up_summary` を足す。fixed の `evidence` は、この run が足した commit の sha に限る (workflow が `head_sha..HEAD` に含まれることを確かめ、完全な sha に直す。controller は書式と finding id を確かめる。下の「実装で変えたこと」)。
- PR のタイトルと本文は書き換えない (`pr_title`・`pr_body` を要求しない)。

## 変更点

| パッケージ | 変更 |
|---|---|
| `packages/contracts` | RunRequest に任意の `kind` (`"issue"` / `"follow_up"`) と `follow_up` 節 (`pull_request: { number, url }`、`head_sha`、`findings: [{ id, kind, author?, path?, line?, body }]`、`ci_failures: [{ id, workflow, job, conclusion, log_tail?, log_unavailable? }]`)。run-result の `status` に `no_changes` (`kind` が `follow_up` のときだけ有効)。成果物 `dispositions`・`follow_up_summary`。リポジトリ設定 `follow_up` (`review`、`ci`、`max_runs_per_pull_request`、`max_usd_per_pull_request`、`max_consecutive_failures`) |
| `packages/core` | RunRecord に `kind` と `follow_up` (`pull_request`、`origin_run_id`、`head_sha`、`trigger: { event_ids, ci_signature? }`)。台帳の型と純粋関数 (`selectFollowUps`: 台帳・PR の状態・review・workflow run から、起動するイベント・止める理由・コメントを返す)。`Controller.dispatch` の優先順位に follow-up を足す。`advance` / `publishResult` の follow-up 分岐 (台帳の更新、返事、PR への通知)。`resolveRepositoryConfig` に `follow_up` |
| `packages/core/src/ports.ts` | `PullRequestSource` port (`readPullRequest`、`listChangesRequestedReviews`、`listReviewComments`、`listWorkflowRuns`、`fetchFailedJobLogs`、`commentOnPullRequest`、`replyToReviewComment`、`setPullRequestRunning`)。`FollowUpLedgerStore` port |
| `packages/adapter-github` | `GitHubPullRequestSource` (上の port の実装。association・state・dismiss・reviewer ごとの最新状態の絞り込み、ログの取得の上限と redirect の制限)。#23 で #63 の `CONTROLLER_PERMISSIONS` に `actions: "read"` を足し、応答の permissions の完全一致の検査にも足す |
| `packages/workflow-aidd` | `follow-up` phase とプロンプト、区切りと整形 (#68 の処理を共通化)、`dispositions` の検証、`no_changes` の返し方 |
| `packages/runner` | `no_changes` を受け入れる (bundle を要求せず、publish しない)。ingest は `base` = 固定した head sha のまま今の検査をする (変更なし)。publish は follow-up のとき remote の先頭を確かめてから push する (`expectedRemoteTip`) |
| `packages/platform-docker` | `StagedDockerRunner` が `no_changes` と follow-up の `blocked` で publish の stage を起動しない (ingest は起動する)。follow-up の publish stage に `expectedRemoteTip` を渡す |
| `apps/controller` | `GitWorkspaceManager.prepare` が follow-up のとき PR の branch を fetch して sha を確かめる。台帳のファイル store。release gate の ruleset の検査対象に follow-up の base branch。ホスト config の `follow_up`。prune が `closed` の台帳を消す。`status` に follow-up の件数と止まった PR |
| docs | README (follow-up の節、上限、止まった PR の戻し方、App の権限に actions:read (#23)、CI ログがモデル API に送られること)、CLAUDE.md (Runtime invariants、Egress and credentials の App の権限) |

## 不変条件への影響

| 不変条件 (CLAUDE.md) | 影響 |
|---|---|
| GitHub を変更するのは controller だけ | 変わらない。PR へのコメント・返信・ラベルは controller (tick と worker) だけが行う。workflow は `dispositions` を成果物として返すだけ |
| stage ごとに要るものだけを渡す。controller の token はどの container にも渡らない | 変わらない。CI ログは controller が取って request に入れる。agent stage に GitHub への経路を足さない |
| runner token | #63 のまま (repository 単位の contents:write、publish の直前に発行、publish の後に失効)。follow-up のために権限を広げない |
| 自動マージ・main への直接 push をしない | 変わらない。push 先は既存の `aidd/` の branch だけで、force しない。`isAllowedBranch` も変えない |
| zero-commit の success と自動実行される path の変更を拒否する | `succeeded` については変わらない。`no_changes` は bundle を作らない別の status で、publish に進まない。follow-up の commit も ingest が commit ごとに自動実行される path を拒否する |
| `result.json` が commit marker | 変わらない |
| workspace は base commit の fixed copy。host は source workspace で git を実行しない | fixed copy の起点が PR の先頭になるだけで、作り方 (bare repository に fetch して bundle にする) は同じ |
| 緊急停止 | dispatch の拒否、launch の直前・各 stage の前・publish の前・返事の前・`succeeded` の前の確認、stop が run を締めること、resume の拒否条件がそのまま follow-up run に効く。台帳には触らない |
| restart reconciliation と cleanup | follow-up run も RunRecord なので、#66 の引き継ぎと run ラベルでの cleanup がそのまま効く |
| `aidd:needs-info` の再開は信頼できる association だけ | 同じ判定 (`isTrustedAssociation`) を review の作者に使う。緩めない |
| `.aidd/autopilot.json` は default branch からだけ読み、ホストの上限を狭めるだけ | `follow_up` も同じ規則 |
| Model API への送信 | CI ログと review の本文が新たに送られる。`repository_model_data_policies` の承認の範囲に入ることを README に書く |

## 実装の分け方

1. **PR 1 (#22)**: follow-up run の仕組み全体とレビューの起動。contracts・core・台帳・workspace の準備・publish の事前確認・`no_changes`・workflow の `follow-up` phase・返事・上限・コンフリクト・stop/cleanup/reconcile/並列。CI の起動は入れない。App の権限は変えない (PR と review の読み取りは pull_requests read で足りる)。
2. **PR 2 (#23)**: CI の起動。App の権限に actions:read、workflow run と job の読み取り、ログの取得と整形と redaction、失敗の署名と連続失敗の上限。README に App の権限の変更手順 (GitHub の App 設定で権限を足し、installation の所有者が承認する) を書く。

#66・#63 はマージ済み。PR 1 は #68 のマージ後に始める。PR 2 は PR 1 のマージ後に始める。

## 試験計画

- **core の単体**
  - `selectFollowUps`: 信頼できる作者の `CHANGES_REQUESTED` で起動する / `CONTRIBUTOR`・`NONE`・`FIRST_TIME_CONTRIBUTOR` の review では起動しない / `COMMENTED`・`APPROVED`・dismiss 済み・後で approve した reviewer の review では起動しない / 処理済みのイベントでは起動しない / 終端でない follow-up がある PR では起動しない / 回数・予算・連続失敗の上限で止まり、コメントは1回だけ / `dirty` でコンフリクトのコメントを head と base の組み合わせごとに1回 / `unknown` では判断しない / polling の間隔
  - 台帳: RunRecord の保存の後・台帳の更新の前で落ちても、次の tick で同じイベントで2回起動しない / prune の後も処理済みのイベントで起動しない
  - dispatch の優先順位 (retry → needs-info → follow-up → aidd:run) とリポジトリの上限
  - follow-up の `advance`: head が動いていたら launch せず、イベントを戻す / `succeeded` で返事を書き `markDone` を呼ばない / `no_changes` で返事だけ / `blocked` を PR に通知し、Issue のラベルを変えない / 緊急停止中は launch・publish・返事をしない
  - 1 run の予算 = min(タスクの上限、PR の予算の残り)
- **adapter の単体 (偽の transport)**: review の絞り込み、inline コメントを同じ review と同じ作者に限る、返事のメンションの無害化と長さ。#23: workflow run の完了待ち (in_progress が残る間は判断しない、push から 120 秒)、`cancelled` を失敗に数えない、job の数・download・渡す量の上限、Range が効かない応答の打ち切り、2回目の redirect と https 以外の拒否、`actions: read` の権限の完全一致
- **workflow の単体**: 信頼しないデータが区切りの中にあり、区切りタグの偽装が置き換えられる / 整形と redaction / `dispositions` が finding id と一致しなければ失敗 / fixed の evidence が足した commit でなければ失敗 / ハーネス検証が通らなければ `succeeded` にしない
- **runner の単体**: `no_changes` で bundle を要求しない / ingest が PR の先頭を base にして fast-forward でない tip (祖先でない) を拒否する / publish がローカルの remote で、先頭が動いていたら `branch-moved`、fast-forward でない push を拒否される
- **controller アプリ**: 台帳のファイルの mode と atomic な書き込み / follow-up の workspace の準備が PR の branch を fetch し、sha が違えば失敗 / release gate が follow-up の base branch を検査する / prune が `closed` の台帳だけを消す
- **e2e**: fixture の autopilot の PR に信頼できる作者の変更要求 → follow-up run が同じ branch に commit を足し、返事が付き、PR は1つのまま / 信頼できない作者の変更要求では起動しない / 上限に達すると止まり PR にコメント / follow-up の最中の stop で push も返事もしない。#23: 失敗した workflow run → follow-up、同じ署名の連続で止まる、CI ログが区切りの中にある
- **`npm run test:docker`** (stage container の入力と publish を変えるので必須。実行記録を verification ドキュメントに残す)
  - follow-up run の seed が PR の先頭から始まり、agent stage の commit を ingest が受理し、publish stage がローカルの bare remote の既存 branch に fast-forward で push する
  - publish の前に remote の branch を別の commit に進めておくと、push せずに `branch-moved` で終わる
  - `no_changes` で ingest は結果を検証し、publish の container は起動しない
  - follow-up の agent stage の最中の stop で、container が消え、push されず、run が blocked になり、ラベル付きの資源が残らない
- 検証のコマンド: `npm run typecheck`、`npm test`、`npm run test:e2e`、`npm run test:docker`、`scripts/check-home-paths.sh`、`scripts/check-vendor.sh`

## 完了条件

#22 (PR 1):

- 信頼できる作者の `CHANGES_REQUESTED` の review で follow-up run が起動し、同じ PR に修正の commit が足される (force push なし)
- 信頼できない作者の review では起動しないことを試験で確かめる
- 指摘ごとに fixed / deferred / rejected と根拠が PR に返信される
- 上限に達すると止まり、PR にその旨が書かれる。コンフリクトは PR にコメントして人に回る
- 緊急停止中は follow-up run も dispatch・publish されない
- `npm test` / `npm run typecheck` / `npm run test:e2e` が通り、`npm run test:docker` の記録がある

#23 (PR 2):

- PR の GitHub Actions が失敗すると follow-up run が起動し、修正の commit が足される
- 同じ失敗の連続の上限で止まる
- CI ログが信頼しないデータとして区切られ、上限の中で渡ることを試験で確かめる
- controller の App の権限に actions:read が入り、README に権限の変更手順がある
- `npm test` / `npm run typecheck` / `npm run test:e2e` が通る

## 実装で変えたこと (#22)

実装 (#22 の PR) で、上の決定から次の3点を変えた。coordinator の承認済み。

- **`no_changes` でも ingest の stage を起動する**: host は agent stage の出力を ingest の検証の後でしか読まない (CLAUDE.md の Runtime invariants)。status が `no_changes` だと分かるのは ingest の後なので、ingest を飛ばすと検証していない出力を読むことになる。ingest は `no_changes` に bundle があれば拒否する (`bundle-unexpected`)。runner は commit のある `no_changes` を `no_changes_with_commits` で `blocked` にする。
- **follow-up の `blocked` は push しない**: Issue の run の `blocked` は、受理された bundle を WIP の branch として push する。follow-up の branch はレビュー中の PR なので、`succeeded` のときだけ push する。
- **fixed の evidence を確かめるのは workflow**: controller は commit の一覧を持たないので、workflow が `head_sha..HEAD` の commit と照らし、7桁以上の接頭辞を完全な sha に直す。どの commit にも当たらない、または複数に当たる evidence は `follow_up_evidence_invalid` で `blocked` にする。controller は dispositions の書式と finding id の一致を確かめる。

ほかに、実装で具体的にしたこと:

- 台帳は `follow_up_run_ids`・`processed_events` の代わりに `runs: [{ run_id, event_ids, outcome?, consumed_usd? }]` を持つ。処理済みのイベントは superseded でない run の `event_ids` から求める。終端になった run は台帳に1回だけ数える。
- #68 の `harness_verification` をそのまま使う。リポジトリの `verify` を follow-up の request にも固定し、出力の整形 (`sanitizeOutputTail`) は review の本文と同じ `sanitizeUntrustedText` を使う。
- 指摘は 1 run あたり 100 件、本文は 1 件 8000 文字まで。
- follow-up の review phase の `pr` は使わない (PR のタイトルと本文は書き換えない)。
- リスク判定 (#24、`review_risk`) は follow-up では行わない。request に `review_risk` を入れないので、risk phase も ingest のパス照合もラベルも無い。PR には Issue の run の判定が残る。follow-up の commit を判定し直すことは、必要になったら別 Issue で扱う。
- 期間予算 (#74) は follow-up の dispatch にも効く。上限で止めたときは PR にコメントせず、レビューは未処理のまま次の polling で判断し直す。

## 実装で変えたこと (#23)

- CI の失敗は、別の `ci_failures` 節ではなく、`findings` の `kind: "ci"` (id `ci-<job id>`) として渡す。dispositions・返信・検証の経路を
  review の指摘と共有できる。本文は workflow 名・job 名・結論・ログの末尾で、1 件 8000 文字 (指摘の上限) に収める (ログは約 7000 文字)。
- イベント id は `ci:<head sha>` の1つ (run id を含めない)。同じ sha では1回しか起動しない。workflow ごとに最新の run だけを見るので、
  re-run で直った workflow は失敗に数えない。
- 「先頭の commit の push から 120 秒」は、push の時刻を読まず、最新の run の作成から 120 秒で代える。
- 同じ失敗の連続: CI の follow-up を記録するときに、署名と回数 (`repeats`) を RunRecord の `follow_up.trigger.ci` に残す。台帳の
  `last_ci_signature`・`consecutive_failures.ci` には、その run が実際に動いて終わった (成功または失敗した) ときに移す。superseded
  (起動の前に先頭が動いた・PR が閉じた) の run は何も起動していないので数えない。前に動いた CI の follow-up と同じ署名なら回数を 1 足し、
  `max_consecutive_failures` に達したら `ci_repeated` で止める。成功した follow-up でも CI の回数は 0 に戻さない
  (戻すと、直らない失敗が回数の上限まで回り続ける)。
- 失敗した job の名前は dispatch (tick lock の中) で読み、署名に使う。ログは worker が launch の直前に読む。
- ログの redirect は API の応答の `location` を1回だけ、https のときだけたどり、GitHub の token を付けない。2回目の redirect は
  fetch の `redirect: "error"` で拒否する。
- App の権限は #78 (automation) が足した Actions: Read をそのまま使い、adapter も #78 の `GitHubWorkflowRuns` を拡張した。
- ログの保存先 (`*.blob.core.windows.net`) は末尾指定の Range (`bytes=-n`) を無視して全体を 200 で返し、開始位置の指定 (`bytes=a-`) には
  206 で答える (レビューで確認)。そこで 200 と `Content-Length` > 1 MiB が返ったら、`bytes=<size-1MiB>-` で取り直す。206 は
  `Content-Range` がログの最後の byte まで届くものだけを受け入れ、5 MiB を超えて切れた本文は末尾として使わない。末尾が取れなければ
  「ログを取得できなかった」と書く (途中の部分を末尾として渡さない)。
- run の一覧は `head_repository.full_name` が PR のリポジトリのものだけを使い (fork の同名 branch を除く)、「workflow ごとの最新」は
  `workflow_id` でまとめる。Actions の API が失敗しても review の起動と polling の記録は止めない (CI だけをその回は見送る)。

## 設計のレビューで所有者が決めたこと (2026-11-30)

- **CI は GitHub Actions だけ**: controller の App に足す権限は actions:read だけ。他の App の check run と commit status (Checks read・Commit statuses read が要る) は対象にしない。広げるなら別 Issue にする。
- **止まった PR を戻すコマンドは作らない**: 戻すには台帳のファイルを手で消す。README にその手順を書く。
- **既定で有効**: ホスト config に `follow_up` を書かなくても、上限の既定値 (3回、`max_usd_per_task` 分、連続失敗2回) で有効になる。
