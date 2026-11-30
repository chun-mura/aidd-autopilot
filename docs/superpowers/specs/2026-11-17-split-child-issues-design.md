# 大きな Issue で実装に入らず分割を促すフロー 設計書

**日付**: 2026-11-17
**status**: approved (design-review 4回と差分レビュー1回の指摘を反映済み。2026-11-30 に main で読み直した)
**前提**: `2026-07-31-modular-core-design.md` のモジュラーコア、`2026-11-28-assurance-isolated-runtime-design.md` の
段階実行 (seed・deps・agent・ingest・publish)、`2026-11-29-triage-needs-design-design.md` の設計要否の判定 (PR #58)。
行番号は 2026-11-30 の main (PR #58 のマージ後) に基づく。

## 背景

- triage は `size: L` を返せるが、workflow は L を M と同じに扱い、設計の後にそのまま1本の PR まで進む
  (`packages/workflow-aidd/src/workflow.ts:66-77`。`decideDesign` が設計を実施させ、承認後はそのまま implement に入る)。L の Issue は1タスクの予算 (`max_usd` / `max_wall_clock_seconds`)
  を超えて blocked になるか、レビューできない大きさの PR になる。
- 子 Issue への分解は、最初の設計書で将来スコープ、phase2 で「サブプロジェクト5」とされたまま手が付いていない。
- 対話側の `/aidd:issue-implement` は、規模超過のとき `/aidd:issue-split <設計書> <番号>` を提案して止まる
  (aidd PR #81)。autopilot も同じ地点で止まる。

## 目的

- 設計の結果、分割が要ると判定された Issue で、実装に入らずに止める。
- 人が `/aidd:issue-split` で子 Issue を作るのに要る、レビュー済みの設計書を PR として残す。
- 分割の判断 (要るか・どこで切るか) を autopilot に持ち込まない。要るかは aidd の `design-doc` の目安で
  design-review が判定し、どこで切るかは人が `issue-split` の対話で決める
  (「aidd-autopilot は新しい領域ロジックを足さない」)。

## 経緯: 採らなかった案

- **controller が子 Issue を自動で作る** (design-review 1・2回目): 承認ラベルの束縛、作成の冪等性、作成済みの子の同定、
  ラベルの競合、版を戻す手順がそれぞれ新しい状態と GitHub 操作を要し、指摘が収束しなかった。
  `issue-split` が対話で既に扱っていることの二重実装でもある。
- **autopilot が分割案を作って提示する** (3回目): issue-split の判定 (単位の数・依存) を autopilot で再実装することになり、
  人が issue-split でやり直すので重複する。当時 runner イメージに取り込んでいた aidd (0.25.2) には
  `skills/issue-split/` が無く、前提も成り立たなかった (現在の 0.109.0 には有るが、重複の理由は変わらない)。
- **設計書ブランチの差分を API で検査する** (3回目): 既存の `succeeded` の PR も差分を検査しておらず、設計書 PR は人がレビューする。
  新しい port と、恒久的な失敗源 (API の 404 / 422) を足すほどの効果が無い。

## 対象外

- 分割案の作成、子 Issue の作成、サブ Issue と blocked_by の登録 (人が `/aidd:issue-split` で行う)
- 子 Issue の再分割の制限 (作成を人が行うので、再分割も人が判断する)
- 親 Issue のクローズ

## 前提条件

- 1つの run の恒久的な失敗で他の run と tick が止まらないこと。#5 (closed) で満たされた:
  `reconcileExistingRuns` (`apps/controller/src/main.ts:678-698`) が run ごとに例外を捕まえ、
  `Controller.reconcile` (`packages/core/src/controller.ts`) が失敗を `transient_failures` に数えて、
  恒久的な失敗か `MAX_TRANSIENT_FAILURES` (`packages/core/src/failure.ts`) で blocked にする。
  この設計は恒久的な失敗源を足さないよう workflow 側でも検査する (下記「止める条件」) が、
  モデルの出力に依存する経路をすべて塞げる保証は無いので、この仕組みに頼る。

## 全体の流れ

```
aidd:run
  → triage
  → decideDesign (PR #58) が設計を実施させたときだけ design (generate → review → fix, 既存)
  → 最後の design-review が split_needed=true、または aidd:size-L
       ├─ いいえ → implement → verify → review → PR (既存の流れ)
       └─ はい  → RunResult status=split_proposed (追加のセッションは起動しない)
  → controller: 検査 → 設計書だけの PR を作成 → 固定文のコメント → ラベル aidd:split-proposed (終端)

人: 設計書 PR をレビューしてマージ
  → /aidd:issue-split <設計書のパス> <親の番号>
  → 作られた子に aidd:run を付ける
```

## Workflow pack の変更 (`packages/workflow-aidd`)

### design-review が分割の要否を返す

`design-doc` skill は保存後に「変更ファイル5超、または独立してマージ可能な単位が2つ以上」で `issue-split` を
提案する。この判定を、レビューを通った最終版の設計書に対して行うため、最後の design-review
(`critical: false` を返したセッション) に `split_needed` を書かせる (fix で設計が変わっても判定が古くならない)。
design-review のプロンプトに、上の目安をそのまま書く。

```json
{"critical": false, "findings": [], "split_needed": true}
```

`split_needed` はすべてのラウンドで boolean 必須とし、読むのは `critical: false` の最後のラウンドだけにする。
出力 schema に条件付きのキーワード (`if`/`then`) を使わないため (`claude --json-schema` での対応が未確認)。
既存の型ガード `isDesignReviewArtifact`、出力 schema と `assets/prompts/design-review.md` の返却形を合わせて直す。

### 止める条件

設計の承認後、次のどちらかなら implement に進まず `split_proposed` を返す。

- `split_needed == true`
- `task.size == "L"` (人が `aidd:size-L` を付けた)

設計を実施しなかった run (`decideDesign` の `label_s` と `direct`) は止めない。判定の根拠になる設計書が無いため。
`aidd:size-L` は `label_ml` の行で必ず設計を実施させるので、2つ目の条件は設計の後に必ず評価される。

triage の L だけでは止めない (モデルの見積もりで、設計の判定を上書きしないため)。triage の L は `triage_ml` の行で
設計を実施させ、分割の要否はその設計の design-review が判定する。止める理由を `split_trigger`
(`"review"` / `"size_label"`) として artifacts に残す。両方が成り立つときは `review` にする (設計書の判定を根拠にするため)。

**返す直前の検査** (workflow 内、ワークスペースのローカル git だけを使う。GitHub の API は呼ばない)。
base は controller が固定した base commit (`base_sha`) とする。段階実行のワークスペースには `origin/main` が無く
(seed stage は base commit を `refs/heads/aidd-base` として取り込むだけ)、ref はモデルが動かせるので、
runner が agent stage で受け取る `AIDD_RUNNER_BASE_SHA` を workflow プロセスにも渡す
(`packages/runner/src/cli.ts` の `WORKFLOW_PASSTHROUGH`。commit id で、資格情報ではない)。
外れたら `blocked` (`failure_code: design_doc_not_added`) を返す。

1. `doc_path` が `^docs/design/[a-z0-9][a-z0-9._-]{0,99}\.md$` に全文一致する (改行・制御文字を含まない)。
   `docs/design/` は design-generate の規約なので、この検査は workflow pack に置く
2. `verifyDesignDocument` をもう一度通す (HEAD に通常ファイルとして存在し、clean で、ブランチが一致する)。
   最後の design-review のセッションがブランチを戻した場合を捕まえる
3. base が渡されていて、commit として解決できる (`git rev-parse --verify --quiet <base_sha>^{commit}`)。
   解決できなければ 4 を判定できないので止める (終了コードだけでは「パスが無い」と「base が無い」を区別できないため、先に確かめる)
4. base からの差分が、設計書の新規追加1件だけである。`git diff --name-status --no-renames <base_sha>...HEAD` の出力が
   ちょうど1行 `A<TAB><doc_path>` であること。次をまとめて捕まえる
   - 既存の設計書を指して差分の無いブランチを返す (出力が空)
   - 既存の設計書を書き換えただけ (`M`)
   - 設計書と一緒に `.github/workflows/*` など別のファイルをコミットする (2行以上)。PR は「設計書」として読まれるため

`base_sha` は controller が `workspace.base_branch` (`.aidd/autopilot.json` で決まる) の先端から作った固定コピーの commit で、
RunRecord にも `base_sha` として残る。PR の base は `succeeded` と同じく `request.workspace.base_branch`
(無ければ `LEGACY_PULL_REQUEST_BASE`) なので、差分の基準と PR の基準はそろう。RunRequest に base を足す必要は無い。

2〜4 が外れたまま返すと、controller の PR 作成が差分なしで恒久的に失敗するか、設計書以外の変更が「設計書 PR」として出るため、ここで止める。
clean であることは 2 で確かめる (既存の `inspectLocalWorkspace` を別に呼ばない)。

**この検査は信頼の境界ではない**: workflow は agent stage でモデルと同じ権限で動く。base を commit id にしても、
モデルは `git replace` で HEAD 側の commit を差し替えて見せる (`git diff` は設計書だけを示し、bundle と push は
実際のコードの commit を運ぶ) ことや、検査の実行自体を妨げることができる。ここでの検査は早めに止めるためのもので
(`--no-replace-objects` で置き換えを無視する)、強制は下記「Runner の変更」の ingest stage が行う。
PR 作成が恒久的に失敗しても、前提条件のとおり、その run だけの失敗にとどまる。

**`WorkspaceVerifier` の変更**: port (`packages/workflow-aidd/src/workspace-verifier.ts`) は `inspectLocal` と
`verifyDesignDocument` しか持たないので、3・4 をまとめた1メソッド (例: `verifyDesignDocumentOnlyChange({cwd, base, path})`) を足す。
実装は `git-workspace-verifier.ts`、テストの fake verifier も変える。`runDesign` の戻り値に `split_needed` を足す。

## Runner の変更 (`packages/runner`、`packages/platform-docker`)

段階実行では、ブランチの bundle の作成・検査・push を status ごとに決めている。`split_proposed` は設計書のブランチを
PR にするので、`succeeded` と同じ扱いにする。

- `packages/runner/src/runner.ts` の `withBranchBundle`: commit の無い `split_proposed` は `succeeded` と同じく
  `blocked` (`no_branch_commits`) に変える
- `packages/runner/src/ingest.ts`: `split_proposed` も bundle を必須にする (`bundle-missing`)。さらに、別のコンテナで
  検証済みの bundle と controller が固定した base について、`base..tip` のすべての commit が触るパスが result の
  `doc_path` ただ1つで、それが `^docs/design/[a-z0-9][a-z0-9._-]{0,99}\.md$` に一致し、最終の差分が
  その新規追加1件 (`A`) だけであることを確かめる。外れたら拒否する (`split-not-design-only`)。
  途中の commit で足して後で消したコードも、merge すると履歴に入るので拒否する
- `packages/runner/src/git.ts`: runner のすべての git 呼び出しに `GIT_NO_REPLACE_OBJECTS=1` を付け、置き換え ref を無視する
  (ingest の scratch リポジトリには bundle の1本の branch ref しか取り込まないので、`refs/replace` はもともと入らない)
- `packages/platform-docker/src/staged-runner.ts`: `split_proposed` も bundle が無ければ恒久的な失敗にし、
  bundle を publish stage で push する
- `packages/runner/src/cli.ts`: `AIDD_RUNNER_BASE_SHA` を workflow プロセスに渡す (上記「返す直前の検査」)

ingest のその他の検査 (自動実行されるパス・シンボリックリンク・サイズ) は status によらず同じで、変えない。

## 契約の変更 (`packages/contracts`)

contracts の変更は、`run-result` の `status` の enum に `split_proposed` を足すことだけである。

status ごとの必須 artifacts は、既存の分担どおり schema ではなく controller の `publishResult` が `requiredArtifact` で検査する。
`split_proposed` の必須 artifacts は次の3つ。workflow は既存の `total_cost` も `succeeded` と同じく出す。

- `branch`: 作業ブランチ
- `doc_path`: 設計書のリポジトリ相対パス
- `split_trigger`: `"review"` または `"size_label"`

**schema_version は上げない。** 旧 controller が `split_proposed` を受け取ると、結果の読み取り (`validateRunResult` の
enum 検査) で拒否し、その run を blocked にする。未知の値を解釈して誤動作する経路は無く、
`2026-07-31-modular-core-design.md`「前提崩壊」の項の目的 (未対応 controller は未知の契約を実行しない) は満たされる。
失うのはその run 1件 (設計書のブランチは push されない) で、controller と runner イメージは config の digest 固定で
同時に切り替わるので、通常の配備では起きない。

## Controller の変更 (`packages/core`)

### 状態

`RunState` に終端の `split_proposed` を足す。`needs_info` と同じく、この状態から controller が再開することは無い。

### 変更箇所 (status の値と `IssueSource` を列挙しているところ)

- `packages/core/src/run-record.ts`: `RunState` の union
- `packages/core/src/state.ts`: `TransitionEvent` の `result_received.status` の `Extract<RunState, …>`、`terminalStates`
  (終端なので、この状態からは遷移しない)。`nextState` の `collecting` は status をそのまま次の状態にするので変えない
- `packages/core/src/ports.ts`: `IssueSource` に `markSplitProposed`
- `packages/core/src/controller.ts`: `isTerminalState`
- `apps/controller/src/main.ts`: `ShadowIssueSource` の `markSplitProposed`、`PredictedTerminalResult.state` と
  `terminalState()` の status の列挙
- `apps/controller/src/status-report.ts` (終端と要対応の state)、`apps/controller/src/prune.ts` (終端の判定)
- テストの fake `IssueSource` (`packages/core/test/controller.test.ts`、`apps/controller/test/main.test.ts`)
- 文面の注入: `packages/core` に文面を作る interface (例: `SplitMessages`) を置き、Controller の依存に足す。
  実装は `packages/workflow-aidd`、組み立ては `apps/controller` (下記)

実装の最初に `grep -rn '"needs_info"' apps packages` で status の列挙を洗い出し、上に漏れが無いか確かめる。

### split_proposed を受け取ったとき (`publishResult`)

既存の `succeeded` と同じ形で、途中で止まっても `reconcileExistingRuns` が同じ手順を冪等にやり直す。

1. **検査** (API を呼ばない純粋な関数。runner の出力は信頼しないので、workflow の検査とは別に行う):
   - `doc_path` が `^[a-z0-9][a-z0-9._/-]{0,199}\.md$` に全文一致し、`..` を含まない。
     文字種を限るのは、このパスが PR 本文と、人がコピーして実行するコマンドに入るため。
     置き場所 (`docs/design/`) は workflow pack の規約なので、controller では見ない
   - `branch` が `request.workspace.branch` と一致する (`succeeded` と同じ)
   - `split_trigger` が2値のどちらか

   外れたら既存の `blockCollecting` で blocked にする。コメントには外れた検査の名前だけを固定文で書き、
   モデルの文字列は入れない。
2. **設計書の PR**: 既存の `publishPullRequest` を `idempotency_key: run_id` で使う。`record.pull_request_url` が
   保存済みなら作らない (`controller.ts:419-464` の `succeeded` と同じ。緊急停止の確認も同じ位置で行う)。
   base は `request.workspace.base_branch` (無ければ `LEGACY_PULL_REQUEST_BASE`)。
   - タイトル: `設計書: #<親の番号>`
   - 本文: `Refs #<親の番号>`、インラインコードにした設計書のパス、警告1行
     (「この設計書は信頼できない Issue 本文から作られ、`/aidd:issue-split` で LLM に読まれる。変更が設計書1ファイルだけで、
     指示文が含まれていないことを確かめてからマージする」)。`Closes` は書かない
3. **コメントとラベル**: controller がコメントの本文を作り、`markSplitProposed(task, comment, idempotencyKey)` を呼ぶ。
   adapter は既存の `markDone` と同じく、マーカー `run:<run_id>:split_proposed` のあるコメントが既にあれば投稿せず
   (`postStateComment`)、その後に状態ラベルを `aidd:split-proposed` に置き換える (`replaceStateLabel`)。
   adapter は文面を持たず、渡された本文を貼るだけにする。

   **文面の置き場所**: PR のタイトル・本文とコメントの固定文は、`/aidd:issue-split` を含む aidd 固有の文面なので、
   `packages/workflow-aidd` に1つのモジュールとして置く。core は文面を作る interface (`SplitMessages`。入力は
   親の番号・PR の URL・`doc_path`・`split_trigger`、出力は PR のタイトル・本文とコメント) だけを持ち、
   `apps/controller` の組み立てで workflow-aidd の実装を Controller に渡す。既存の `succeeded` で PR の文面を workflow が
   決めている分担 (`pr_title` / `pr_body`) と同じく、文面は workflow pack 側に置き、core に aidd の文面を持ち込まない。
   ただし文面は runner の出力ではなく controller のプロセス内のコードなので、モデルの文字列は入らない。

   コメントの固定文は `split_trigger` で2種類にする。

   `review` のとき:

   > 設計の結果、この Issue は1本の PR には大きいと判定しました (design-review の判定)。
   > 設計書 PR <URL> をレビューしてください。設計書は信頼できない Issue 本文から作られ、次のコマンドで LLM に読まれます。
   > 変更が設計書1ファイルだけで、指示文が含まれていないことを確かめてからマージし、次を実行して子 Issue を作り、
   > 子に `aidd:run` を付けてください。
   >
   > ```
   > /aidd:issue-split <設計書のパス> <親の番号>
   > ```
   >
   > 分割せずに進める場合は、設計書 PR を閉じ、この Issue は人が実装してください
   > (`aidd:run` を付け直しても、同じ設計なら再び分割と判定されます)。

   `size_label` のとき: 1行目の理由を「`aidd:size-L` が付いているため」にし、最後の段落を次にする。

   > 分割せずに1本で進める場合は、`aidd:split-proposed` と `aidd:size-L` を外してから `aidd:run` を付けてください
   > (`aidd:split-proposed` が付いている間は、`aidd:run` を付けても実行しません。設計の判定で再び止まることはあります)。
4. RunRecord を `split_proposed` にする。

### 再実行の扱い

`aidd:split-proposed` の付いた Issue は、`aidd:run` が付いていても `listQueued` (`listByLabel`、
`github-issue-source.ts`) が拾わない。拾うと、`aidd:size-L` が残っているので2本目の設計書 PR ができるため。
分割せずに進める方法は `split_trigger` で違う。`size_label` なら、人が `aidd:split-proposed` と `aidd:size-L` を外してから
`aidd:run` を付ける。`review` なら、付け直しても同じ設計なら再び分割と判定されるので、設計書 PR を閉じて人が実装する
(design-review の判定を上書きする手段は、要るとわかるまで足さない)。
この手順は親 Issue の固定文コメントに書いてあるので、除外したときに別の通知はしない (`listQueued` に副作用を持たせない)。

## 失敗の扱い

| 失敗 | 扱い |
|---|---|
| design-review の出力に `split_needed` が無い (`critical: false` のとき) | 既存の `invalid_*_artifact` と同じく blocked |
| 返す直前の検査 (base の ref が無い、差分が設計書の新規追加1件でない など) に合わない | workflow が `blocked` (`design_doc_not_added`) |
| controller の検査 (`doc_path`・`branch`・`split_trigger`) に合わない | `blockCollecting` で blocked。外れた検査名を固定文でコメント |
| PR 作成・コメント・ラベルの失敗 | 既存の `succeeded` と同じ経路でやり直す |

この設計が足す GitHub 操作は、既存の `succeeded` と同じ PR 作成・マーカー付きコメント・ラベル置換だけである。
差分の無いブランチで PR 作成が恒久的に失敗する経路は、workflow の返す直前の検査で止める。
それでも残る恒久的な失敗は、前提条件の `reconcileExistingRuns` の修正で、ほかの run を止めないようにする。

## 安全性

設計書はモデルの出力で、元は信頼できない Issue 本文である。

- GitHub に自動で書くのは、設計書の PR と固定文のコメントだけ。PR のタイトル・本文・コメントにモデルの文字列を入れない
  (設計書のパスは許可リストの文字種に限り、インラインコードにする)
- 設計書 PR のマージと子 Issue の作成は人が行う。
- **新しい経路**: 設計書は、人が手元で実行する `/aidd:issue-split` で LLM の入力になる。既存の `succeeded` の PR
  (人がコードとしてレビューする) とは読み手が違う。手元のセッションは人の `gh` の権限で動くので、設計書に埋め込まれた
  指示が人の権限で実行されうる。固定文のコメントで、設計書に指示文が無いことをレビューで確かめてからマージ・実行するよう
  求める。issue-split 側で設計書を信頼できない入力として扱うかは aidd の範囲で、この設計では変えない

## 運用

- `controller status` (`apps/controller/src/status-report.ts`) に `split_proposed` を、`needs_info` と同じく人の対応待ちとして出す。
  件数の行に `split-proposed` を足し、要対応の表の理由に `split_trigger` を出す。
- RunState を1つ足すので、旧版の controller はその記録を読めない。旧版へ戻す前に、`controller status --json` で
  `split_proposed` の記録を確かめ、state ディレクトリから退避する。終端状態なので、退避しても進行中の処理は失われない。
  手順 (ファイルの場所と退避のコマンド) は README に書く。
- ラベルを作るコマンド (旧 `init-repo`) は今は無い。`aidd:split-proposed` は、他の状態ラベル (`aidd:running`・`aidd:done`) と
  同じく adapter が付ける。README のラベルの表に足す。

## テスト

- contracts: `status` の enum が `split_proposed` を受理する
- workflow: `split_needed` true / false、`aidd:size-L`、両方のとき `split_trigger` が `review`、triage の L だけでは止めない、
  `critical: false` で `split_needed` の欠落なら blocked。返す直前の検査で blocked になる場合
  (既存の設計書を指す、既存の設計書を書き換えただけ、設計書と一緒に別のファイルをコミットした、
  最後のレビュー後にブランチが base に戻された、`origin/main` が解決できない、`doc_path` が `docs/design/` の外)
- workflow (`SplitMessages` の実装): 2種類のコメントと PR の文面にモデルの文字列が入らない、`review` の文面に
  「ラベルを外して付け直す」手順が無い
- state: `split_proposed` への遷移と、`split_proposed` からの遷移が例外になること
- controller (fake `IssueSource`):
  - 必須 artifacts (`branch`・`doc_path`・`split_trigger`) の欠落と、検査の失敗 (`doc_path` の文字種・`..`・改行、`branch` 不一致) で blocked
  - PR のタイトルと本文、コメントにモデルの文字列が入らない
  - PR 作成後・コメント後・ラベル置換前の各時点で止まった後の再実行で、PR とコメントを二重に作らない
- adapter (fake transport): `aidd:split-proposed` の付いた Issue を `listQueued` が拾わない、`markSplitProposed` の冪等性
- runner: commit の無い `split_proposed` が `blocked` になる、ingest が bundle の無い `split_proposed` を拒否する、
  ingest が設計書の新規追加1件以外 (コードの同梱、途中の commit で足して消したコード、`docs/design/` の外、
  既存の書き換え、`git replace` で設計書だけに見せかけた commit) を拒否する、
  staged runner が `split_proposed` の bundle を publish する
- e2e: L で split_proposed になる fixture を追加する

## 未決事項

- 設計書 PR がマージされずにクローズされた場合。今は人が親から `aidd:split-proposed` を外して扱い直す。
- 子 Issue の run が、親の設計書 (`issue-split` が子の本文に書くパス) を読むか、子ごとに設計し直すか。
  今の design フェーズは子ごとに設計書を作る。
- `split_needed` の閾値を `design-doc` の目安のままにするか、予算から見た上限を足すか。
