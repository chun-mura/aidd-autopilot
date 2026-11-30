# 知見の提案 (知識ファイルへの PR) 設計書

**日付**: 2026-11-30
**status**: approved
**対象 issue**: chun-mura/aidd-autopilot#30
**前提**: main (5088c70)。#66 (run ごとの worker) と #63 (GitHub App。runner token は publish の直前に発行) はマージ済み。open の #67 (`split_proposed`。ingest の「設計書だけ」の検査) と #68 (ハーネス検証) がマージされた状態を前提にする。aidd は vendor の pin (`image/vendor/LOCK.json`、aidd 0.109.0) の時点。

## 背景

- run は毎回まっさらな状態で始まり (`--no-session-persistence`、`packages/workflow-aidd/src/claude-executor.ts:147`)、前の run で分かったこと (そのリポジトリの落とし穴、繰り返し指摘されること) が次に引き継がれない。
- agent stage の Claude Code は workspace を cwd にして動くので、対象リポジトリの `CLAUDE.md` と `.claude/` を読み込む。知識をリポジトリに入れれば、次の run から効く。
- 見えない場所に記憶を貯めると、プロンプトインジェクションで記憶が汚されても気づけない。知識はリポジトリの中に、PR のレビューを通して入れる (Issue の方針)。
- ingest が拒否する自動実行される path (`DEFAULT_AUTO_EXEC_PATHS`、`packages/runner/src/ingest.ts:39-49`) は `.github/workflows/**`・`.github/actions/**`・`.gitmodules`・`.envrc`・`.vscode/**`・`.devcontainer/**`・`.husky/**`・`.aidd/autopilot.json` で、**`CLAUDE.md`・`AGENTS.md`・`.claude/**` は入っていない**。つまり今も、普通の run の PR が `CLAUDE.md` を書き換えられ、レビューする人がコードの差分に紛れたその変更を見落とせば、次の run からの指示が変わる。
- aidd の `retro` (`image/vendor/aidd/skills/retro/SKILL.md`) は **aidd 自身の資産** (aidd のコマンド・hooks・skills の利用記録と還流 issue) の棚卸しで、利用側リポジトリの知識を扱わない。利用側の事故から `CLAUDE.md` などへ足す側は `incident-retro`、削る側は `asset-audit` の担当と、それぞれの SKILL.md に書かれている。3つとも `disable-model-invocation: true` で、`AskUserQuestion` で人に確かめながら進む対話型の手順である。headless の run の中では、モデルが自分で起動できず、質問にも答えが来ない。

## 目的

- 成功した run の終わりに、次の run に効く知見を、対象リポジトリの知識ファイルへの変更案として人に届ける。
- 変更案は人のレビューなしにマージされない。
- 抽出の中身 (何を知見とするか) は aidd が持ち、autopilot は「起動・検査・届ける」だけを持つ。
- 知識ファイルの置き場と、1回に足せる量の上限をリポジトリ設定で決められる。

## 範囲外

- リポジトリの外 (ホストや DB) に記憶を貯める仕組み (Issue の範囲外)。
- 知見の抽出の手順そのもの (aidd の担当)。
- follow-up run (#22/#23) の後の知見の提案。follow-up のレビュー指摘は知見の材料として有力だが、初版は Issue の run の成功時だけにする。follow-up の仕組みが入った後に、同じ phase を follow-up の成功時にも動かすかを決める。
- 知識ファイルの整理・削除 (aidd の `asset-audit` の担当で、人が手元で行う)。
- `.claude/**` を自動実行される path に足すこと。所有者の決定で、別の PR で `DEFAULT_AUTO_EXEC_PATHS` に足す (下の「設計のレビューで所有者が決めたこと」)。

## 決めたこと

| 項目 | 決定 | 理由 |
|---|---|---|
| 同じ PR か別 PR か | **別 PR にする**。知見の変更は、作業の PR とは別の branch (`aidd/<...>-knowledge-<run_id>`) に、作業の branch ではなく base commit から作り、別の PR (`知見: #<Issue 番号>`、ラベル `aidd:knowledge`) にする | 下の「別 PR を選んだ理由」 |
| 知識ファイルの変更の検査 | ingest に「知識ファイルだけ」の検査を足す。知見の branch は、`base..tip` のどの commit もリポジトリ設定の `knowledge.paths` に合う通常のファイルだけに触れ、各ファイルは `.md` で、追加・変更だけ (削除と rename は拒否)、足した行の合計が `knowledge.max_added_lines` 以下、差分の合計が `knowledge.max_bytes` 以下であることを確かめる。外れたら知見の branch だけを捨てる (`knowledge-rejected`)。作業の branch の結果には影響させない | #67 の `split-not-design-only` と同じく、agent の container の中の検査は偽装できる (`git replace` など) ので、検証済みの bundle と固定した base の上で ingest が強制する。知見の失敗で、本来の仕事 (作業の PR) を失わない |
| 置き場の制限 | `knowledge.paths` は `CLAUDE.md`、`AGENTS.md`、`docs/` 配下のパターン (`docs/agents/**` など) に限る。`.claude/**`、`.github/**`、`.aidd/**`、自動実行される path に重なるもの、`..` や絶対パスは設定エラー | 知識は読まれる文書に限り、実行される設定 (`.claude/settings.json` の hooks など) に広げない |
| 作業の PR の中の知識ファイルの変更 | この設計では拒否しない。作業の PR が `knowledge.paths` に触れているとき、controller は PR 本文の末尾に固定文「この PR は知識ファイル (<path>) を変更しています。次の run からの指示が変わります」を足す | 人が Issue で `CLAUDE.md` の更新を頼むことは正当にある。拒否すると正当な仕事が止まる。見落としを防ぐために目立たせる (所有者の決定) |
| aidd の skill の使い方 | autopilot は、aidd が提供する**モデルが起動できる・質問をしない**知見の抽出の skill を、知見の phase のプロンプトから1回起動し、その skill が返す構造化の出力 (下の「aidd に求める interface」) を検査するだけにする。今の `retro` は対象が違い (aidd 自身の資産)、`incident-retro` は対話型で `disable-model-invocation` なので、どちらもそのままは使えない。所有者の決定で、aidd のリポジトリに headless の知見の抽出の skill を足し、autopilot は vendor の pin を上げてそれを呼ぶ | autopilot に「何を知見とするか」の判断を書くと、aidd と autopilot で同じ種類の知識が二重になる (CLAUDE.md の「重複禁止」)。Issue の決めること「aidd の retro に autopilot 向けの出力形式が要るか」への答えは「要る。ただし対象は retro ではなく incident-retro の系統」 |
| 抽出の材料 | 同じ run の phase の成果物 (triage、design、implement、verify の各回の結果、review の指摘と disposition)、ハーネス検証の失敗の要約 (#68)、知識ファイルの今の内容。Issue の本文は今どおり信頼しないデータとして区切る | 「次の run に効く」知見は、この run で手戻りになったこと (検証の失敗、review の指摘) に出る。成果物は Issue の本文の影響を受けうるので、提案は信頼しないものとして人がレビューする |
| いつ動かすか | Issue の run が `succeeded` になる直前 (review の後、成果物を書く前)。`needs_info`・`blocked`・`split_proposed` では動かさない | 作業の PR が作られる run だけを対象にし、PR の数を作業の PR 1つにつき最大1つに抑える。失敗した run の知見は重要だが、作業の PR が無いと人が文脈を追えない (範囲外の候補) |
| 予算 | 知見の phase の予算は、run の残り予算と `knowledge.max_usd` (既定 0.5、ホストの `max_usd_per_task` の 20% 以下) の小さい方。残りが足りなければ phase を飛ばし、作業の結果は変えない | 知見のために本来の仕事の予算を食わない |
| 有効にする条件 | リポジトリ設定 `knowledge.enabled` (既定 false)。ホスト config の `knowledge_proposals` (既定 false) と両方が true のときだけ動く | PR が増え、指示の汚染の経路にもなるので、既定では動かさない (opt-in) |
| PR の数の上限 | `knowledge.max_open_pull_requests` (既定 1)。dispatch の時点で、そのリポジトリの open の `aidd:knowledge` PR がこの数以上なら、request の `knowledge.enabled` を false にして run を出す | レビューされない知見の PR が積み上がると、人が全部を読まなくなる。読まれない提案は意味がない |
| 知見の PR の本文 | controller が固定の書式で組み立てる。冒頭に「この PR は次の run から読まれる指示を変えます。自動ではマージされません。内容がモデルの出力で、Issue の本文の影響を受けうることを前提にレビューしてください」を置き、元の Issue と作業の PR へのリンク、変更したファイルと行数を書く。モデルが書いた要約 (`knowledge_summary`) は 2000 文字に切り、`@` をメンションとして効かない形にして、引用の中に置く | レビューする人に、これが何を変える PR かを最初に伝える |
| 人のレビュー | 知見の PR の base は作業の PR と同じ base branch で、release gate がすでに「PR 必須」の ruleset を確かめている。autopilot は approve もマージもしない (今の不変条件)。ruleset で必須の承認数を 1 以上にすることを README で求める | Issue の「人のレビューなしにマージされる経路がない」。所有者の決定で、ruleset の承認数に頼り、release gate では検査しない |
| publish | publish stage が2つの branch を順に push する (作業の branch、知見の branch)。runner token は #63 のまま1つで、push のたびに force を使わない。知見の branch の push が失敗しても作業の branch の結果は変えない | token の発行と失効を1回に保つ。新しい branch なので fast-forward の問題は起きない |
| PR の作成の順序 | 作業の PR を作り、`markDone` の前に知見の PR を作る。知見の PR の作成に失敗したら、作業の PR にコメントで知らせ (冪等)、run は `succeeded` にする | 知見は付属物で、本来の仕事の完了を妨げない |

### 別 PR を選んだ理由

1. **レビューの単位が違う**: 作業の PR は「この Issue を正しく直したか」、知見の PR は「この文を、今後のすべての run が読む指示にしてよいか」を問う。後者は影響が run 1回を超えて続く。同じ PR に混ぜると、人は作業の差分を見て approve し、知識ファイルの変更が一緒に入る。commit を分けても、approve とマージは PR 単位なので、知見だけを断ることができない。
2. **ingest の規則で強制できる**: 別 branch なら、ingest がその branch を「知識ファイルだけ」に限って検査できる (#67 の設計書だけの PR と同じ形)。同じ PR の別 commit では、「どの commit が知見か」を agent の出力 (commit message など) に頼ることになり、偽装できる。
3. **今の ingest は知識ファイルを自動実行される path として扱っていない**: `CLAUDE.md`・`AGENTS.md` は実行されないが、毎回の agent のセッションに指示として読み込まれる。自動実行される path の規則で守られていない以上、知見の変更を独立した PR にして、人が単独で判断できるようにする必要がある。
4. **断るのが安い**: 知見の PR を閉じても作業の PR は残る。同じ PR だと、知見を断るには commit を外す作業が要る。

### 採らなかった案

- **同じ PR の別 commit**: 上の理由。PR の数が増えないことは利点だが、断れないことと、ingest で分けられないことの方が重い。
- **知見を作業の branch から作る (作業の PR の上に積む)**: 作業の PR のマージを待たないとマージできず、作業の PR を閉じると知見も使えなくなる。知識ファイルの変更は作業の変更に依存しないので、base commit から作る。
- **autopilot に知見の抽出のプロンプトを書く**: aidd の `incident-retro` と同じ種類の判断を autopilot が持つことになり、二重になる。
- **今の `retro` / `incident-retro` をそのままプロンプトから読ませる**: `disable-model-invocation` を迂回することになり、対話の手順 (`AskUserQuestion` の回答を待つ) が headless で成り立たない。
- **知識ファイルを自動実行される path に足し、作業の PR で拒否する**: 人が Issue で知識ファイルの更新を頼んだ場合も止まる。
- **知見をホストの data directory に貯めて次の run の prompt に足す**: Issue の範囲外。人のレビューを通らない記憶になる。

## aidd に求める interface

aidd のリポジトリに、次を満たす skill (名前は aidd が決める。ここでは `knowledge-proposal` と呼ぶ) を求める。

- モデルが Skill ツールで起動できる (`disable-model-invocation` を付けない)。質問をせず、材料が足りなければ「提案なし」を返す。
- 入力: 対象リポジトリの作業コピー (cwd)、知識ファイルの置き場 (`knowledge.paths`)、量の上限、run の材料 (上の「抽出の材料」。プロンプトで渡す)。
- 出力: 次の JSON (autopilot はこの形だけを検査する)。

```json
{
  "proposals": [
    {
      "path": "CLAUDE.md",
      "rationale": "verify で 2 回同じ失敗 (lint の対象外のファイル) があった",
      "evidence": ["verify-1", "verify-2"],
      "change": "## 検証\n- lint は `npm run lint:all` で実行する。`npm run lint` は src だけを見る"
    }
  ],
  "summary": "lint のコマンドの違いを CLAUDE.md に足す提案"
}
```

- `proposals` は 0〜5 件。`path` は渡した置き場に合うもの。`evidence` は run の材料の id (phase 名と回数) を指す。`change` は追記する Markdown で、知識ファイルの既存の節の末尾か新しい節に追記する (書き換えと削除は提案しない)。
- skill は、知見を「次の run の行動が変わるもの」(コマンドの違い、落とし穴、繰り返し指摘されたこと) に絞り、この run 固有の事実 (Issue 番号、今回の変更内容) を入れない。

autopilot の workflow は、この出力を検査し (形、置き場、量)、`change` を指定のファイルに追記して、知見の branch に commit する。commit と branch の作成は workflow のコードが行い、モデルには行わせない (どのファイルに何を書いたかを確定させるため)。

aidd 側の skill が入るまで、#30 の実装は始めない。vendor の pin を上げる (`scripts/update-vendor.sh aidd <commit>`) 変更を、実装 PR の最初の commit にする。

## 流れ

1. **dispatch**: リポジトリ設定とホスト config で有効か、open の知見の PR が上限未満かを確かめ、request に `knowledge` (`enabled`、`paths`、`max_added_lines`、`max_bytes`、`max_usd`) を固定する。retry は固定した値を使う。
2. **workflow** (agent stage): review の後、`succeeded` を返す前に、`knowledge.enabled` なら知見の phase (プロンプト `knowledge.md`) を動かす。プロンプトは aidd の skill を起動させ、出力を構造化の成果物で受け取る。workflow のコードが出力を検査し、`git switch -c <knowledge branch> <base commit>` (base commit は `AIDD_RUNNER_BASE_SHA`、#67 と同じ) で知見の branch を作り、追記して commit し、作業の branch に戻る。提案が0件、検査に通らない、予算が足りない、のどれでも知見の branch を作らず、`knowledge_skipped` に理由を残す。作業の結果は変えない。
3. **runner / ingest**: 作業の branch の検査は今のまま。知見の branch があれば、同じ bundle に入れ、「知識ファイルだけ」の検査をする。通らなければ知見の branch を bundle から除き、`knowledge-rejected` と理由を成果物に残す。
4. **publish**: 作業の branch、続けて知見の branch を push する。
5. **controller**: 作業の PR を作り (今のまま。作業の PR が知識ファイルに触れていれば固定文を足す)、知見の branch が push されていれば知見の PR を作って `aidd:knowledge` を付ける。両方とも緊急停止の確認の後。その後 `markDone`。

## 変更点

| パッケージ | 変更 |
|---|---|
| `packages/contracts` | リポジトリ設定 `knowledge` (`enabled`、`paths`、`max_added_lines` (1〜200、既定 40)、`max_bytes` (1〜16384、既定 4096)、`max_usd`、`max_open_pull_requests` (1〜3、既定 1))。RunRequest に `knowledge`。成果物 `knowledge_branch`、`knowledge_summary`、`knowledge_skipped`、`knowledge_rejected` |
| `packages/core` | `resolveRepositoryConfig` に `knowledge` (置き場の制限、ホストの上限との比較)。dispatch での有効の判定と open の知見の PR の数。`publishResult` で知見の PR の作成、作業の PR の本文への固定文。知見の PR の本文の組み立て |
| `packages/core/src/ports.ts` | `IssueSource.publishKnowledgePullRequest`、`countOpenKnowledgePullRequests` |
| `packages/adapter-github` | 知見の PR の作成とラベル (冪等。既存の PR の検索は `head` で行う、今の `publishPullRequest` と同じ形)、open の `aidd:knowledge` PR の数 |
| `packages/workflow-aidd` | 知見の phase とプロンプト、aidd の skill の出力の検査、知見の branch の作成と追記と commit (モデルではなく workflow のコード) |
| `packages/runner` | ingest の「知識ファイルだけ」の検査 (`knowledge-not-docs-only` など、理由ごとのコード)。bundle に2つ目の branch。publish の2つ目の push |
| `packages/platform-docker` | `StagedDockerRunner` が2つ目の branch を publish stage に渡す |
| `apps/controller` | ホスト config `knowledge_proposals`。`status` に知見の PR の件数 |
| `image/vendor` | aidd の pin を、知見の抽出の skill を含む版に上げる |
| docs | README (知見の提案の節、有効にする条件、ruleset の承認数、作業の PR の固定文)、CLAUDE.md (Runtime invariants に知見の branch の検査) |

## 不変条件への影響

| 不変条件 (CLAUDE.md) | 影響 |
|---|---|
| GitHub を変更するのは controller だけ | 変わらない。知見の PR は controller が作る |
| 自動マージ・main への直接 push をしない | 変わらない。知見の PR も人がレビューしてマージする。push 先は新しい `aidd/` の branch |
| ingest が検証し、host は検証済みのファイルだけを読む。zero-commit の success と自動実行される path の変更を拒否する | 知見の branch にも ingest の検査 (自動実行される path、symlink、大きさ) に加えて「知識ファイルだけ」の検査を当てる。作業の branch の規則は変えない |
| stage ごとに要るものだけを渡す。runner token は publish stage だけ | 変わらない。publish stage が push する branch が最大2つになるだけ |
| 緊急停止 | publish の前・各 PR の作成の前・`markDone` の前の確認が、知見の PR の作成にも効く |
| `.aidd/autopilot.json` は default branch からだけ読み、ホストの上限を狭めるだけ | `knowledge` も同じ規則 |
| Model API への送信 | 知識ファイルの内容と run の成果物が送られる (今の run の範囲の中) |

## 試験計画

- **core の単体**: `knowledge` の設定の検査 (`.claude/**`・`.github/**`・自動実行される path・`..` の拒否、ホストの上限) / 無効・open の知見の PR が上限のとき request の `knowledge.enabled` が false / 知見の PR の本文の固定文、要約の切り詰めとメンションの無害化 / 知見の PR の作成の失敗で作業の run が `succeeded` になり、作業の PR にコメント (冪等) / 作業の PR が知識ファイルに触れたら固定文が付く / 緊急停止中は知見の PR を作らない
- **workflow の単体**: skill の出力の検査 (件数、置き場、量、追記だけ) / 知見の branch が base commit から作られ、作業の branch に影響しない / 提案0件・予算不足で知見の branch を作らず、作業の結果が変わらない / Issue の本文が区切りの中にある
- **runner の単体 (ingest)**: 知識ファイルだけの追記を受理 / 置き場の外、`.md` 以外、削除・rename、量の超過、途中の commit で別のファイルに触れて後で戻したもの、`git replace` の偽装、symlink を拒否し、作業の branch は受理されたまま / publish が2つの branch を push し、2つ目の失敗で1つ目の結果を変えない
- **e2e**: fixture で、成功した run が作業の PR と知見の PR の2つを作り、知見の PR に `aidd:knowledge` が付く / 無効の設定では知見の PR を作らない / 知見の PR が承認なしにマージされる経路が autopilot に無い (approve とマージの API を呼ばない)
- **`npm run test:docker`** (ingest と publish を変えるので必須。実行記録を verification ドキュメントに残す): 実 container で知見の branch が ingest を通り、publish stage がローカルの bare remote に2つの branch を push する / 知識ファイル以外に触れた知見の branch が捨てられ、作業の branch だけが push される
- **次の run で参照されること**: 実機 (sandbox のリポジトリ) で、マージした知見を含む base から run を起動し、モデルの出力にその知見が反映されることを確かめて verification ドキュメントに記録する。単体試験では、agent stage の cwd が workspace で、`--setting-sources` などで project の `CLAUDE.md` の読み込みを止めていないことを、`buildClaudeArguments` の試験で固定する
- 検証のコマンド: `npm run typecheck`、`npm test`、`npm run test:e2e`、`npm run test:docker`、`scripts/check-vendor.sh`、`scripts/check-home-paths.sh`

## 完了条件

#30 の完了条件と同じ。

- run の後に、知識ファイルへの変更案が PR として人に届く
- 変更案が人のレビューなしにマージされる経路がない (autopilot は approve もマージもせず、base branch は PR 必須の ruleset で守られる)
- 次の run で、マージされた知識が参照される (CLAUDE.md / AGENTS.md 経由。実機の記録)
- `npm test` / `npm run typecheck` / `npm run test:e2e` が通り、`npm run test:docker` の記録がある

## 設計のレビューで所有者が決めたこと (2026-11-30)

- **aidd に headless の知見の抽出の skill を足す**: モデルが起動でき、`AskUserQuestion` を使わない skill を aidd のリポジトリに足す。autopilot は vendor の pin を上げてその skill を呼ぶ。上の「aidd に求める interface」の JSON の形を、aidd と autopilot の間の契約とする。aidd 側の変更が入るまで #30 は実装しない。
- **`.claude/**` は自動実行される path にする**: 対象リポジトリの `.claude/settings.json` の hooks は、そのリポジトリで Claude Code を使う人の手元と、次の run の agent stage で自動で実行される。別の PR で `DEFAULT_AUTO_EXEC_PATHS` に `.claude/**` を足す。`.claude/` を変える Issue は autopilot では処理しない。この設計の `knowledge.paths` が `.claude/**` を設定エラーにすることと整合する。
- **作業の PR の中の知識ファイルの変更は拒否しない**: PR 本文の末尾に固定文を足して目立たせる (上の表のとおり)。
- **人のレビュー必須は ruleset の必須承認数で担保する**: release gate で承認数までは検査しない (今の gate は PR 必須と bypass actor を見る)。README で、base branch の ruleset の必須承認数を 1 以上にすることを求める。
