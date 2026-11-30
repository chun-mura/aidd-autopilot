# automation (schedule と base branch の CI 失敗からの起動) 設計書

**日付**: 2026-11-30
**status**: approved
**対象 issue**: chun-mura/aidd-autopilot#27
**前提**: main (5088c70)。#66 (run ごとの worker プロセス、dispatch / advance の分割、run lock) と #63 (GitHub App) はマージ済み。open の #68 (ハーネス検証) がマージされた状態を前提にする。base branch の CI 失敗の trigger は、follow-up run の設計 (`2026-11-30-follow-up-runs-design.md`) の #23 が controller の App に足す actions:read を使う。予算は #28 に依存する (下の「#28 に求める interface」)。

## 背景

- 起動のきっかけは、人が Issue に `aidd:run` を付けることだけ。flaky test の修正、依存の更新、定期的な掃除のような、人が起動しない種類の仕事を回せない。
- リポジトリ設定 `.aidd/autopilot.json` は default branch からだけ読まれ、tick ごとに1回解決される (`packages/core/src/repository-config.ts`、`apps/controller/src/main.ts` のゲート)。ここに宣言を足せば、PR の中で自分の起動条件を書き換えられない。`.aidd/autopilot.json` は ingest の自動実行される path に入っていて (`packages/runner/src/ingest.ts:48`)、agent の PR では変えられない。
- #66 で tick は短い区間だけ tick lock を持ち、run ごとの worker が run lock を持って run を進める形になる。
- Issue の本文は workflow で `<UNTRUSTED_ISSUE_CONTEXT>` として区切られる (`packages/workflow-aidd/src/workflow.ts:369-377`)。誰が書いた Issue でも同じ扱いになる。

## 目的

- リポジトリが default branch の設定で automation を宣言でき、schedule (cron 式) と base branch の CI 失敗で起動する。
- 起動の前に、network も秘密も無い container でスクリプトの preflight を実行し、0 で終わらなければ起動しない (fail closed)。
- automation は Issue を1件作り、その後は既存の経路 (`aidd:run` → dispatch → PR) で処理する。
- automation ごとに、1時間あたりの起動回数と同時実行数の上限を持ち、超えた起動は捨てて記録する。
- 緊急停止中は automation も起動しない。

## 範囲外

- Slack、外部から叩ける webhook、LLM の preflight (Issue の範囲外どおり)。webhook を入れるなら別 Issue にする。
- base branch 以外 (PR の branch、任意の branch) の CI 失敗。PR の CI 失敗は follow-up run (#23) が扱う。
- CI ログの末尾を Issue に載せること。所有者の決定は「本文はテンプレートと trigger のデータだけ」で、ログはデータとして載せない (下の「残る注意点」)。
- 過去の起動の取りこぼしを全部やり直すこと (backfill)。
- cron 式の名前 (`MON`、`JAN`) と拡張 (`@daily`、`L`、`W`、`#`、秒の欄)。
- 期間ごとの予算の集計と上限そのもの (#28)。

## 決めたこと

| 項目 | 決定 | 理由 |
|---|---|---|
| 宣言の置き場 | `.aidd/autopilot.json` の `automations` (配列、最大 10 件)。default branch の版だけを読む (今の規則のまま) | 起動条件・指示のテンプレート・preflight を、そのリポジトリの所有者のレビューを通った版からだけ取る。agent の PR はこのファイルを変えられない |
| automation の id | `^[a-z0-9][a-z0-9-]{0,39}$`。リポジトリの中で一意 | 状態ファイル名、Issue の印、ラベルに使うため、文字種を絞る |
| trigger の種類 | `schedule` (`cron`) と `ci_failure` (`workflows`: workflow 名の配列、1〜10件) の2つ。1つの automation に1つ | Issue の初版の範囲 |
| cron の解釈 | 5 欄 (分 時 日 月 曜日)、数・`*`・範囲 `a-b`・リスト `a,b`・刻み `*/n` と `a-b/n` だけ。時刻は UTC だけ。日と曜日の両方が `*` でないときは、どちらかに合えば合う (POSIX cron と同じ) | 夏時間で同じ時刻が2回ある・無い問題を持ち込まない。依存を足さず、core の純粋関数で書けて試験しやすい。名前や拡張は無くても書ける |
| cron の状態の置き場 | `<data_directory>/<mode>/automations/<owner>__<repo>__<id>.json` (0600、tmp に書いてから rename)。中身: `last_slot` (最後に扱った予定時刻)、`fires` (直近1時間の起動時刻)、`last_ci_run_ids` (workflow ごとに最後に扱った workflow run id)、`discarded` (直近の捨てた起動の理由と時刻、最大 50 件) | 他の controller の状態 (RunRecord、緊急停止の marker) と同じ data directory に置く。owner だけが読める。リポジトリに状態を置くと、状態の更新のたびに commit が要り、PR のレビューを通らない書き込みが生まれる |
| 停止の後の扱い (catch-up) | 予定時刻を遡ってやり直さない (backfill しない)。tick のたびに「今以前で最も新しい予定時刻」を求め、それが `last_slot` より新しければ1回だけ起動して `last_slot` をその時刻にする。止まっていた間に予定時刻が何回あっても、起動は最大1回 | 所有者の決定。ホストが止まっていた間の分をまとめて起動すると、同じ種類の Issue が一度に並び、上限にぶつかるだけになる |
| 初めて見た automation | 状態ファイルが無いときは、起動せずに `last_slot` を「今以前で最も新しい予定時刻」にする。`ci_failure` は、各 workflow の最新の完了した run id を `last_ci_run_ids` に記録するだけで起動しない | 設定をマージした直後や、data directory を作り直した直後に、過去の予定時刻や過去の失敗で起動しない |
| 予定時刻が古すぎるとき | 最も新しい予定時刻が今より `catch_up_window_minutes` (既定 60、ホストで変更可) より古ければ、起動せずに `last_slot` だけ進め、`discarded` に `stale_slot` を残す | 長く止まっていた後の1回は、その時刻に意味がある仕事 (夜間の掃除など) でなければ不要なことが多い。1時間以内の遅れなら起動する |
| ci_failure の判定 | `GET /repos/{o}/{r}/actions/runs?branch=<base_branch>&event=push&status=completed` で、宣言した workflow 名の run のうち `last_ci_run_ids` より新しいものを見る。workflow ごとに最も新しい完了した run だけを判定に使い、その `conclusion` が `failure` か `timed_out` なら起動する。`last_ci_run_ids` はその run id に進める | 古い失敗の後に成功していれば、もう直っている。同じ失敗 (同じ run id) で2回起動しない。base branch は解決済みの `base_branch` (無ければ default branch) |
| preflight | 任意。`preflight.commands` (1〜5件、各 1000 文字以内、制御文字は不可。`setup.commands` と同じ制約) と `preflight.timeout_seconds` (全体、既定 120、最大 600)。base branch の先頭の fixed copy の上で、`--network none`、秘密なし、uid 10001、read-only root、size-limited tmpfs、他の stage と同じ CPU・メモリ・pids の上限で実行する。全部 0 で終われば起動する。0 以外、時間切れ、container の起動の失敗、fixed copy の準備の失敗は、どれも起動しない | Issue の「秘密なし、network なし、失敗したら起動しない」。リポジトリのコードを実行するので、agent stage と同じ隔離を使う。network を持たないので egress の allowlist も proxy も要らない |
| preflight の出力 | どこにも渡さない。状態ファイルの `discarded` に、終了コードと、整形した stderr の末尾 1 KiB だけを残す (#68 と同じ整形) | preflight の出力を Issue に入れると、リポジトリのコードが controller の資格情報で GitHub に任意の文字列を書けることになる |
| preflight を動かす場所 | tick は「起動の候補」を `queued` の automation fire 記録 (`<data_directory>/<mode>/automation-fires/<fire_id>.json`) として書くだけにし、#66 の worker (`controller run-worker`) と同じ仕組みの worker が preflight と Issue の作成を行う。fire 記録は run と同じく run lock とラベルを持ち、枠 (`max_concurrent_runs`) を1つ使う | preflight は数分かかりうる。tick lock の中で動かすと #66 で短くした tick が長くなる。container を使うので、資源の検査と緊急停止の cleanup・resume の拒否条件に数える必要がある |
| Issue の作成 | controller の資格情報 (App の installation token) で、タイトル = `title_template`、本文 = `body_template` と trigger のデータ (下記)、ラベル = `aidd:run` と `aidd:automation` で作る。テンプレートの差し込みは `{{trigger.<名前>}}` の固定の名前だけで、値はエスケープする (Markdown の記号、`@`、HTML のタグ、改行)。本文の末尾に印 `<!-- aidd-automation:<repository>:<id>:<fire_id> -->` を置く | Issue の決めること (作者と信頼の扱い) への回答。本文に入るのは、リポジトリの所有者がレビューしたテンプレートと、controller が GitHub から読んだ構造化の値だけになる |
| trigger のデータ | schedule: `slot` (予定時刻、ISO 8601)、`automation_id`。ci_failure: 加えて `workflow`、`run_id`、`run_url`、`head_sha`、`conclusion`、失敗した job の名前 (最大 10、各 100 文字) | どれも GitHub の API の構造化の値で、形を検査できる (`run_url` は `https://github.com/<repository>/actions/runs/<数>` の形だけ受け入れる) |
| 作った Issue の扱い | 既存の経路と同じ。workflow では今どおり信頼しないデータとして区切られる。adapter は、印があり、作者が自分の App の bot (`user.type` が `Bot` で、login が App の slug + `[bot]`) である Issue だけを automation の Issue と見なし、TaskRef に `origin: { kind: "automation", automation_id, fire_id }` を付ける | 印は誰でも本文に書ける。作者で確かめないと、人が作った Issue に automation の予算や上限が付く・外れるといった取り違えが起きる |
| 作成の冪等 | fire 記録に Issue の番号を書く。作成の前に、`aidd:automation` ラベルの Issue (open と closed、作成日時が fire 記録の作成以降) を読み、同じ印があればそれを使う | Issue の作成と記録の保存の間でプロセスが死んでも、同じ fire で2件作らない |
| 1時間あたりの上限 | `limits.max_fires_per_hour` (1〜12、既定 1)。直近60分の `fires` の数が上限に達していれば、起動せずに `discarded` に `rate_limited` を残す。schedule の `last_slot` は進める | 上限を超えた起動を後回しにすると、溜まった分が後でまとめて起動する。所有者の Issue のとおり「捨てて記録する」 |
| 同時実行数の上限 | `limits.max_concurrent` (1〜5、既定 1)。その automation の Issue のうち、open で `aidd:done` も `aidd:split-proposed` も付いていないもの (= まだ PR に届いていないもの) と、終端でない fire 記録の合計が上限に達していれば、`discarded` に `concurrency_limited` を残す | flaky test の Issue が直らないまま毎回積み上がるのを防ぐ。PR まで届いた Issue は人のレビュー待ちで、新しい起動を止める理由にしない |
| 1 run の予算 | `limits.max_usd` (任意)。ホストの `max_usd_per_task` とリポジトリの `limits.max_usd` 以下 (超えたら設定エラー、丸めない)。automation の Issue の run は、`origin` で automation を知り、`request.limits.max_usd` をこの値で狭める | 人が起動しない仕事には、より厳しい上限を付けたい (#27 の依存の理由) |
| 期間の予算 | #28 の interface (下記) を使い、起動の前と dispatch の前の両方で確かめる。#28 がマージされるまで #27 の実装 PR はマージしない | 期間の上限が無いまま定時の起動を入れると、合計の費用が読めない |
| 緊急停止 | marker がある間、tick は automation の判定そのものを行わない (状態を進めない)。worker は preflight の container の起動の直前と Issue の作成の直前に marker を確かめ、あれば fire を `stopped` で終える。stop は fire 記録も run と同じく締め、ラベル付きの container を消す。resume は終端でない fire 記録があれば拒否する | stop の間に予定時刻が過ぎても、resume の後の catch-up の規則で最大1回だけ起動する。止めている間に状態を進めて「起動したことにする」と、停止の理由が直った後に必要な仕事が抜ける |
| dry-run | 判定だけを行い、起動する automation と理由を出力する。状態ファイルを書かず、preflight も Issue の作成もしない | dry-run は外部の状態を変えない |
| release gate | automation の宣言があるリポジトリは、既存のゲートに加えて、#28 の期間の上限が設定されていることを要求する | 上の「期間の予算」 |

### 採らなかった案

- **Issue を作らずに直接 run を起動する**: 状態と監査が Issue に残らず、「GitHub を変更するのは controller だけ」は保てても、人が経緯を追えない。needs-info で質問する先も無い。Issue の方針どおり Issue を経由する。
- **cron の状態をリポジトリ (branch や Issue のコメント) に置く**: 状態の更新が GitHub への書き込みになり、API の呼び出しと失敗の経路が増える。data directory なら tick lock の中で atomic に更新できる。
- **停止の間の予定時刻を全部やり直す (backfill)**: 同じ種類の Issue が一度に並ぶだけで、意味のある仕事が増えない。所有者の決定で行わない。
- **ホストのローカル時刻や `timezone` 指定の cron**: 夏時間の扱いが要る。UTC で書けば足りる。
- **cron のライブラリを足す**: 5 欄の部分集合は小さく、純粋関数で全部の分岐を試験できる。依存を増やさない。
- **preflight を host で直接実行する**: リポジトリのコードが controller の資格情報と同じ権限で動く。
- **preflight の出力を Issue の本文に入れる**: リポジトリのコードが controller の資格情報で任意の文字列を書けることになる。
- **上限を超えた起動を待たせて後で起動する**: 待ち行列の状態と、溜まった分の扱いが増える。Issue のとおり捨てて記録する。

## 設定の仕様 (`.aidd/autopilot.json` に足す節)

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
        "body_template": "base の CI が失敗した。失敗した job を再現し、flaky なら直す。\n\n- run: {{trigger.run_url}}\n- commit: {{trigger.head_sha}}"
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

- 未知のキーは拒否する (今の規則)。テンプレートは各 2000 文字まで。差し込める名前は上の trigger のデータだけで、他の `{{...}}` は設定エラーにする。
- `limits` の各値はホストの上限 (`automation_max_fires_per_hour` 既定 4、`automation_max_concurrent` 既定 2) 以下。超えたら設定エラー。
- 設定エラーは今どおり、そのリポジトリの Issue を blocked にする扱いと同じ経路で報告する。automation は起動しない。

## #28 に求める interface

#27 は予算の集計と上限そのものを実装しない。#28 に次を求める。

```ts
interface BudgetLedger {
  /** dispatch・起動の前に呼ぶ。期間の消費 (終端の run の consumed_usd) と予約 (終端でない run の limits.max_usd) から判断する。 */
  check(input: {
    repository: string;
    origin: { kind: "issue" } | { kind: "automation"; automation_id: string } | { kind: "follow_up" };
    requested_usd: number;
    now: Date;
  }): Promise<{ allowed: true; max_usd: number } | { allowed: false; reason: string }>;
}
```

- `origin` ごとに集計できること。RunRecord に `origin` を残し (automation の Issue の run は `origin.kind = "automation"`)、#28 はこれで「automation 全体」「automation ごと」の期間の消費を数える。
- ホスト config に、automation 全体の期間の上限 (例: `budgets.automation.daily_usd`) を置けること。人の Issue の予算と分けて、automation が人の仕事の予算を食い尽くさないようにする。
- `allowed: true` のとき返す `max_usd` (期間の残りで頭打ちにした値) を、1 run の上限として使えること。
- 予約は RunRecord の保存と同じ tick lock の中で決まること (並列の dispatch で上限を超えない)。#66 の dispatch はすでに tick lock の中なので、#28 がその中で `check` を呼べば足りる。

automation は2か所で `check` を呼ぶ。(1) tick が fire 記録を書く前 (`requested_usd` = automation の `limits.max_usd`、無ければリポジトリ・ホストの1 run の上限)。拒否されたら `discarded` に `budget_exhausted` を残す。(2) 作った Issue の run の dispatch (他の run と同じ)。

## 流れ

### tick (tick lock の中、#66 の dispatch の段階)

1. 緊急停止の marker があれば、automation の判定をしない。
2. 解決済みのリポジトリ設定の `automations` を順に見る。状態ファイルを読む (無ければ初期化して、その automation は終わり)。
3. 起動の判定: schedule は予定時刻、ci_failure は workflow run (上の表)。起動しないなら状態だけ進める。
4. 上限の判定: 1時間あたり、同時実行数、#28 の `check`、枠 (`max_concurrent_runs`) の空き。超えていれば `discarded` に理由を残し、状態を進める。枠だけが無いときは状態を進めず、次の tick でもう一度判定する (予定時刻の取りこぼしを防ぐ。catch-up の窓を過ぎたら `stale_slot`)。
5. 起動するなら、`queued` の fire 記録を保存し、状態ファイル (`last_slot` または `last_ci_run_ids`、`fires`) を更新して、worker を起動する。順序は RunRecord と台帳と同じく「記録を保存してから状態を更新」で、間で落ちても次の tick が fire 記録から状態を直す。

### worker (fire 記録)

1. run lock を取る。`queued` → `preflight` に進める。
2. preflight があれば、base branch の fixed copy を作り (`prepareBaseBundle` をそのまま使う)、緊急停止を確かめてから preflight の container を起動する。0 以外・時間切れ・失敗なら fire を `skipped` (`preflight_failed`) で終え、`discarded` に残す。
3. 緊急停止を確かめ、Issue を作る (冪等)。fire を `issue_created` で終え、Issue の番号を残す。
4. container・volume・network を run ラベルで片付ける。

作った Issue は `aidd:run` を持つので、次の tick から既存の経路で dispatch される。

## 変更点

| パッケージ | 変更 |
|---|---|
| `packages/contracts` | リポジトリ設定の `automations` の schema |
| `packages/core` | `resolveRepositoryConfig` に `automations` (ホストの上限との比較、テンプレートの名前の検査)。cron の解析と「今以前で最も新しい予定時刻」を求める純粋関数 (`parseCron`、`latestSlotAtOrBefore`)。automation の判定の純粋関数 (`decideAutomation`: 宣言・状態・GitHub の値・上限から、起動・捨てる理由・新しい状態を返す)。テンプレートの差し込みとエスケープ。fire 記録の型と状態機械 (`queued` → `preflight` → `issue_created` / `skipped` / `stopped` / `failed`)。RunRecord と TaskRef に `origin` |
| `packages/core/src/ports.ts` | `AutomationStateStore`、`AutomationFireStore`、`IssueSource.createAutomationIssue`、`WorkflowRunSource.listCompletedRuns` (base branch)、`BudgetLedger` (#28 が実装) |
| `packages/adapter-github` | Issue の作成 (印、ラベル、冪等の検索)、automation の Issue の判定 (印と作者の App の bot)、base branch の workflow run の読み取り (actions:read。#23 で足す権限を使う) |
| `packages/platform-docker` | preflight の container (`--network none`、秘密なし、uid 10001、read-only root、tmpfs、limits、run ラベル)。`limits.json` に HostConfig を残す (今の stage と同じ) |
| `apps/controller` | tick の automation の段階、fire 記録の worker、状態ファイルの store (mode 0600、atomic な書き込み)、ホスト config (`automation_max_fires_per_hour`、`automation_max_concurrent`、`catch_up_window_minutes`)、stop と resume が fire 記録を数える、prune が終端の fire 記録と、宣言から消えた automation の状態ファイルを消す、`status` に automation ごとの最後の起動と捨てた理由 |
| docs | README (automation の節、設定の例、catch-up の規則、preflight の隔離、上限、#28 の上限が要ること)、CLAUDE.md (Runtime invariants に automation と preflight、緊急停止の対象に fire 記録) |

## 不変条件への影響

| 不変条件 (CLAUDE.md) | 影響 |
|---|---|
| GitHub を変更するのは controller だけ | 変わらない。Issue の作成は controller (worker) だけが行う。preflight は GitHub に触れない |
| stage ごとに要るものだけを渡す | preflight の container は、fixed copy だけを受け取り、秘密を何も受け取らず、network を持たない。新しい stage の中で最も渡すものが少ない |
| stage container の read-only root・capability の削除・`no-new-privileges`・limits | preflight にも同じものを付け、`limits.json` に残す |
| 緊急停止 | tick は判定をせず、worker は container の起動の直前と Issue の作成の直前に確かめる。stop が fire 記録を締め、resume は終端でない fire 記録があれば拒否する。stop の範囲が fire 記録に広がる |
| restart reconciliation と cleanup | fire 記録も #66 の引き継ぎの対象にする。`preflight` で worker が死んだ fire は、container が残っていれば消してから `failed` にする (起動しない側に倒す) |
| `.aidd/autopilot.json` は default branch からだけ読み、ホストの上限を狭めるだけ | `automations` も同じ規則。agent の PR は ingest の自動実行される path の規則でこのファイルを変えられない |
| Issue と comment の本文は自動承認のセッションに入る (作者の信頼が境界の一部) | automation の Issue の作者は controller 自身で、本文はリポジトリの所有者のテンプレートと構造化の値だけ。workflow では今どおり信頼しないデータとして区切る |
| Model API への送信 | automation の Issue の本文とリポジトリの内容が送られる (今の run と同じ)。`repository_model_data_policies` の承認がそのまま要る |

## 試験計画

- **core の単体**
  - cron: 各欄の範囲外・不正な書式の拒否 / `*/15`・`1-5`・`1,3`・`0-30/10` / 日と曜日の OR / 月末・閏年・年をまたぐ `latestSlotAtOrBefore` / UTC で計算する
  - catch-up: 止まっていた間に予定時刻が複数あっても起動は1回 / 初めて見た automation は起動しない / 窓を過ぎた予定時刻は `stale_slot` / 枠が無いときは状態を進めず、次の tick で起動する
  - ci_failure: 最新の完了した run が失敗なら起動、成功なら起動しない / 同じ run id で2回起動しない / 宣言していない workflow は見ない / 初回は記録だけ
  - 上限: 1時間あたり・同時実行数・#28 の拒否で捨て、理由が残る / ホストの上限を超える設定はエラー
  - テンプレート: 未知の名前はエラー / 値のエスケープ (`@`、HTML、Markdown、改行) / `run_url` の形の検査
  - fire 記録の状態機械と、記録の保存の後・状態の更新の前で落ちたときに2回起動しないこと
  - 緊急停止中は判定せず状態を進めない / resume の後に最大1回
- **adapter の単体 (偽の transport)**: Issue の作成のラベルと印 / 同じ印の Issue があれば作らない / 印があっても作者が App の bot でなければ automation の Issue と見なさない / workflow run の読み取りの絞り込み (branch、event、status)
- **platform-docker の単体**: preflight の起動引数 (`--network none`、秘密の不在、read-only、tmpfs、limits、uid、ラベル) / 0 以外・時間切れで起動しない
- **controller アプリ**: 状態ファイルの mode と atomic な書き込み / tick が preflight を待たずに返る / stop が preflight 中の fire を締め、resume が終端でない fire 記録で拒否する / prune / dry-run が状態を書かない
- **e2e**: schedule の automation が上限の中で Issue を作り、既存の経路で PR まで進む / preflight が 0 以外で Issue を作らない / 上限を超えた起動が捨てられ記録が残る / 緊急停止中は起動しない
- **`npm run test:docker`** (新しい container の種類を足すので必須。実行記録を verification ドキュメントに残す): preflight の container から外へ通信できない (DNS も含む) / 環境変数と mount に秘密が無い / 0 以外で終わると Issue を作らない / preflight の最中の stop で container が消え、ラベル付きの資源が残らない
- 検証のコマンド: `npm run typecheck`、`npm test`、`npm run test:e2e`、`npm run test:docker`、`scripts/check-home-paths.sh`

## 完了条件

#27 の完了条件と同じ。

- schedule の automation が、上限の中で Issue を作り、既存の経路で PR まで進む
- preflight が失敗または 0 以外のときに起動しないことを試験で確かめる
- 上限を超えた起動が捨てられ、記録が残る
- 緊急停止中は automation も起動しない
- `npm test` / `npm run typecheck` / `npm run test:e2e` が通り、`npm run test:docker` の記録がある

## 依存と順序

1. #28 (期間の予算) のマージ。#66 (worker と枠) と #63 (App) はマージ済み。
2. ci_failure の trigger は #23 (actions:read) のマージの後。schedule だけを先に入れる場合は、ci_failure の schema を受け入れずに設定エラーにしておき、#23 の後に足す。

## 設計のレビューで所有者が決めたこと (2026-11-30)

- **#27 は #28 の後**: 期間の上限が無いまま定時の起動を入れない。#27 の実装 PR は #28 のマージ後にマージし、release gate は automation の宣言があるリポジトリに #28 の期間の上限を要求する。
- **base の CI 失敗の trigger が使う権限は actions:read だけ** (#23 と同じ決定)。対象は GitHub Actions の workflow run に限る。

## 残る注意点

- **CI ログを Issue に載せない**: base の CI 失敗の automation では、agent は GitHub に通信できないので、ログを読めずに再現から始めることになる。載せるなら、Issue の本文ではなく、#23 の follow-up と同じく request の信頼しないデータとして渡す形を別に設計する。
- **catch-up の窓の既定 60 分**: 長く止まった後の1回を捨てる。夜間の仕事を朝に必ず1回動かしたいなら、automation ごとに窓を指定できるようにする。
