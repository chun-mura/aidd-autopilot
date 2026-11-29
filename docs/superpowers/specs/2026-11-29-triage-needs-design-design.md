---
status: implemented
---

# triage に設計要否の判定を足す 設計書

**日付**: 2026-11-29
**status**: implemented (Issue #3 で実装)
**前提**: main (c6ff649)。行番号はこの時点のもの。

規模: workflow-aidd の1パッケージと contracts の列挙1つの変更 (約9ファイル、1つのまとまった判定の変更なので分割しない)。外部連携・永続化なしのため要約形式。

## 1. 背景と目的

sandbox (`chun-mura/aidd-autopilot-sandbox`) での検証で、設計が要る変更が設計フェーズを通らなかった。

- #9 (クーポン、公開メソッドを追加): 仕様が明確なため triage は `size: S`。`aidd:size-M` ラベルがあったので設計を通った。
- #12 (消費税、`addItem` の引数を変更): 最初の triage は `M` で needs_info。回答後の再開 run では `S` になり、設計と design-review が飛んだ。

原因は3つ。

- `packages/workflow-aidd/assets/prompts/triage.md` に S/M/L の基準がない。元の設計書 (`2026-07-12-aidd-autopilot-design.md:99`) にもない。モデルは差分の小ささで判定する。
- 設計に進むかどうかを、規模だけで決めている (`packages/workflow-aidd/src/workflow.ts:60`)。
- 再開は新しい run で、前回の triage の成果物を持たない (`promptFor` が渡すのはその run の成果物だけ。`workflow.ts:308-329`)。回答で仕様が固まると「残りは細かい実装だけ」と判定され、規模が下がる。

目的: 設計に進むかどうかを、差分の大きさではなく変更の種類で決める。基準は aidd が持つものを使い、autopilot には写さない。

## 2. スコープ / やらないこと

やる:

- triage の出力に `needs_design` (boolean) と `design_reason` (日本語の理由) を足す。
- 判定の基準として、vendored aidd の `skills/issue-implement/SKILL.md` の「## 3. レーン判定」から基準の箇条書きを読み出し、triage のプロンプトに入れる。
- 設計に進むかどうかを4節の判定表で決め、どの行を通ったかを成果物 `design_decision` に残す。
- ラベル S が triage の「設計が必要」を上書きしたときだけ、PR 本文の末尾に workflow が固定文を1行追記する。

やらない:

- **S/M/L の定義を新しく作ること。** size は予算と分割 (`2026-11-17-split-child-issues-design.md`) の判断に残し、設計の要否とは切り離す。
- **再開 run に前回の triage を引き継ぐこと。** 基準が変更の種類で決まれば、再開時に仕様が固まっても判定は変わらない。引き継いでも、最初から S と判定された #9 のような場合は防げない。
- **基準の文面を autopilot に写すこと。** 二重管理になり、aidd 側の更新に追随できない。
- **`design_reason` を PR 本文に出すこと。** モデルの出力を PR 本文に載せると、書式の崩れや mention を防ぐ検査が要る。理由は run の成果物で読める。
- **新しいイベント型を足すこと。** 判定の記録は成果物で足りる (5節)。
- **Issue 本文に書かれた区切り文字列 (`</UNTRUSTED_ISSUE_CONTEXT>` など) の無害化。** 既存の全フェーズに共通するリスクで、この変更で増えない。Issue 作成者を信頼する前提 (CLAUDE.md "Security assumptions") と、人の PR レビューで受ける。判定が誘導されて `direct` になった場合も、最後の確認は PR レビューである。
- **予算の上限を変えること。** 設計に進む run が増えると費用も増える。今回の検証では size M の run で 2.39 USD かかり、host の上限は 3 USD だった。上限の見直しは別の Issue にする。

## 3. 構成と責務

| コンポーネント | 責務 | 配置 |
|---|---|---|
| 基準の読み出し | `loadDesignLaneCriteria(path): Promise<string>`: SKILL.md を読み、基準の箇条書きを文字列で返す。読めない・見つからないときは `DesignCriteriaError` を投げる。読み込みと抽出の両方をここが持ち、呼び出し側はファイルを扱わない | `packages/workflow-aidd/src/design-criteria.ts` (新規) |
| 設計に進むかの判定 | `decideDesign(labelSize, triage): DesignDecision`: 4節の判定表を返す純関数。`overrideNotice(decision): string \| undefined`: PR 本文に足す固定文を返す | `packages/workflow-aidd/src/design-decision.ts` (新規) |
| 実行の順序 | triage の前に基準を1回だけ読み、triage の `execute` に渡す。triage の後に `decideDesign` で分岐し、`artifacts.design_decision` に結果を残す。review の後、`overrideNotice` が文を返せば PR 本文に追記する | `packages/workflow-aidd/src/workflow.ts` の `aiddWorkflow` |
| 基準の受け渡し | `ExecutePhase` 型と `phaseExecutor` が返す関数に、省略可能な第5引数 `criteria?: string` を足し、`promptFor` に渡す。`runDesign`・`runVerification` などの既存の呼び出しは引数を渡さないので変わらない | `workflow.ts` の `ExecutePhase`・`phaseExecutor` (`:166-230`) |
| プロンプトの組み立て | `criteria` があれば、Issue の区切りの外に `<DESIGN_LANE_CRITERIA>` で区切って差し込む | `workflow.ts` の `promptFor` (`:308-329`) |
| エラーの写像 | `DesignCriteriaError` を `failure_code: design_criteria_unavailable` に写す。既存の `WorkspaceError` と同じ並びに分岐を1つ足す | `workflow.ts:91-101` の catch |
| triage プロンプト | 基準を使って `needs_design` と `design_reason` を判定させる | `packages/workflow-aidd/assets/prompts/triage.md` |
| 出力の schema と検査 | `needs_design` (boolean) と `design_reason` (空でない文字列) を必須にする。schema・guard・diagnostics の3か所をそろえる (`phase-schemas.ts` 冒頭のコメントの規則)。既存の診断の理由 (`missing`・`not_boolean`・`not_string`・`empty`) で足り、理由の列挙は増やさない | `phase-schemas.ts`、`workflow.ts` の `isTriageArtifact`、`artifact-diagnostics.ts` の `diagnoseTriageArtifact` |
| 診断に使うフィールド名 | `needs_design` と `design_reason` を足す | `packages/contracts/src/schemas.ts` の `artifactDiagnosticFields` |

新規ファイルを2つ足す。読み出しは aidd の SKILL.md の構成が変わると直し、判定は autopilot の運用方針が変わると直すので、変わる理由が違う。どちらも単体でテストし、判定は表の各行をテストと1対1にする。controller・runner・adapter は triage の中身を読まないので変えない (triage の形を使うのは workflow-aidd と contracts だけ)。

`promptFor` に基準を渡す引数を足すのは、変更を最小にするため。フェーズごとの追加ブロックの仕組みは、2つ目の用途が出るまで作らない。

## 4. インターフェース

triage の出力:

```json
{"ambiguous": false, "questions": [], "size": "S", "needs_design": true,
 "design_reason": "Cart.addItem の引数に taxCategory を足す公開 API の変更", "summary": "..."}
```

- `ambiguous` が true のときも `needs_design` と `design_reason` は必須にする。条件付きの必須にすると schema の if/then と guard の分岐が増え、3か所をそろえる手間が増える。needs_info の run でも判定が `artifacts.triage` に残るので、回答前後の判定を比べられる。

設計に進むかどうか (`decideDesign`):

| row | size ラベル | triage の size | `needs_design` | 設計 |
|---|---|---|---|---|
| `label_ml` | M / L | (見ない) | (見ない) | 進む |
| `label_s` | S | (見ない) | (見ない) | 進まない。人の指定を優先する (2026-11-29 に利用者が決定) |
| `triage_ml` | なし | M / L | (見ない) | 進む |
| `needs_design` | なし | S | true | 進む |
| `direct` | なし | S | false | 進まない |

- size ラベルを付けられるのは、GitHub でリポジトリの triage 以上の権限を持つ人に限られる。ラベルが triage より優先される挙動は今のコード (`workflow.ts:60`) と同じで、この設計で権限を広げない。誰がラベルを付けたかの記録は GitHub の Issue のタイムラインに任せる。

`DesignDecision` (成果物 `design_decision` にそのまま `JSON.stringify` して入れる):

```ts
type DesignRow = "label_ml" | "label_s" | "triage_ml" | "needs_design" | "direct";
type DesignDecision = { run: boolean; row: DesignRow; needs_design: boolean };
```

PR 本文に足す文 (`overrideNotice`):

- `row` が `label_s` で `needs_design` が true のときだけ、次の固定文を返す。それ以外は何も足さない。
- 文にモデルの出力を含めないので、書式の崩れや mention は起きない。

```text
設計: 実施していません。triage は設計が必要と判定しましたが、aidd:size-S ラベルを優先しました。判定の理由は run の成果物 (artifacts.triage) にあります。
```

## 5. データフロー

1. `aiddWorkflow` の try の中で、triage の前に `loadDesignLaneCriteria(DESIGN_CRITERIA_PATH)` を1回呼ぶ。`DESIGN_CRITERIA_PATH` は image 内の固定パス `/opt/aidd-autopilot/vendor/aidd/skills/issue-implement/SKILL.md` (`image/Dockerfile:39` で `image/vendor/` をコピーした先)。request や設定からは受け取らない。
   - 取り出す範囲は、見出し `## 3. レーン判定` の後にある最初の連続した箇条書き (`- ` で始まる行の並び)。後に続く「設計レーン」「直行レーン」の手順は入れない。triage が手順を実行しないようにするため。
2. 取り出した文字列を `execute("triage", ..., criteria)` で渡し、`promptFor` が Issue の区切り (`UNTRUSTED_ISSUE_CONTEXT`) の外に `<DESIGN_LANE_CRITERIA>` で区切って置く。基準は image に固定された信頼できる入力で、Issue 由来ではない。
3. triage が `needs_design` と `design_reason` を返し、`artifacts.triage` に入る (既存の経路)。`ambiguous` なら、ここで needs_info として返す (既存の経路)。この場合 `design_decision` は残らない。
4. `decideDesign(request.task.size, triage)` の結果を `artifacts.design_decision` に入れ、`run` が true なら設計に進む。`artifacts` は後続のフェーズのプロンプトにも `Previous phase artifacts` として渡る (既存の経路)。
5. review の後、`artifacts.pr_body` に review が返した本文を入れるとき、`overrideNotice` が文を返せば末尾に足す。

状態を持つのは各 run の成果物だけで、新しい状態は足さない。判定の持ち主は `decideDesign` だけで、review のモデルは判定を再導出しない。基準の持ち主は aidd で、autopilot は読むだけ。版は `image/vendor/LOCK.json` の pin で決まり、image の digest は RunRecord に固定される。どの基準で判定したかは、記録済みの digest からたどれる。

## 6. エラー処理

| 失敗 | 対処 |
|---|---|
| SKILL.md が無い、読めない | `DesignCriteriaError` を投げる。triage の `phase_started` より前なので、モデルも呼ばず予算も使わない。catch が `failure_code: design_criteria_unavailable` で blocked にする。基準なしの判定に戻さない (戻すと今回の不具合を黙って再現する) |
| 見出しが無い、箇条書きが空 (aidd 側で節の名前や構成が変わった) | 同じく `DesignCriteriaError`。手前で CI のテストが落ちるので、pin を上げる PR の時点で気づける (7節) |
| 例外の詳細 | Issue コメントと成果物には `failure_code` だけを出す。コンテナ内のパスを含む例外メッセージは出さない (既存の failure_code の扱いと同じ) |
| triage の出力に `needs_design` か `design_reason` が無い、型が違う、理由が空 | 既存の artifact 検査で弾き、既存の診断の理由で記録する。今と同じ扱い |
| ラベル S で `needs_design` が true | 設計には進まない。`design_decision` に `row: label_s, needs_design: true` を残し、PR 本文に固定文を追記する。review のモデルの書き忘れに左右されない |

## 7. 運用

- **CI**: `image/vendor/aidd` の SKILL.md から `loadDesignLaneCriteria` で取り出した文字列が、テストに置いたスナップショットと一致することを、workflow-aidd のテストで確かめる。`scripts/update-vendor.sh` で aidd の pin を上げ、基準の文面が少しでも変わっていれば、その PR の CI で落ちる。スナップショットの更新は、基準の変更を人が読んでから行う。
- **デプロイ**: runner image を作り直し (`scripts/build-image.sh`)、`controller verify-images` が通ることを確かめてから、config の runner digest を更新する。contracts の診断フィールド名は image 内の runner だけが検査し (`packages/runner/src/runner.ts:320`)、controller は検査しないので、controller と runner の更新順に制約はない。
- **ロールバック**: config の runner digest を前の版に戻す (CLAUDE.md の image rollback の手順)。triage の新しい項目は workflow の中だけで読むので、controller を戻す必要はない (CLAUDE.md が controller も戻すよう求める `base_branch` の例外には当たらない)。
- **確認**: sandbox で、ラベルなしの #12 相当 (API を変える Issue) が `row: needs_design` で設計に進むこと、README 1行の変更が `row: direct` で進まないことを確かめ、`docs/verification/` に記録する。
- **集計**: `prune` が終わった run の記録を消すので、集計は検証期間の run を対象にし、結果を `docs/verification/` に残す。needs_info で止まった run には `design_decision` が無い。

  ```bash
  bin/aidd-autopilot controller status --json \
    | jq '[.[] | .result.artifacts.design_decision // empty | fromjson] | group_by(.row) | map({row: .[0].row, count: length, needs_design: (map(select(.needs_design)) | length)})'
  ```

  `row: label_s` で `needs_design` が true の run が検証期間中に2件以上あれば、ラベル S を優先する判断を見直す。
- **費用**: 設計に進む run が増える。検証の run のうち2件以上が `failure_code: budget_exceeded` で blocked になったら、runner digest を戻し、予算の上限を見直す Issue を先に片付ける。
