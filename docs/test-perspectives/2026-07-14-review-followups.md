# テスト観点: レビューフォローアップ4件

対象: lib/state.sh (atomic 化)、bin/aidd-autopilot (logs chmod)、pipeline/phases.sh (doc_path 実在チェック)、lib/github.sh (未テスト関数のカバレッジ)

## 1. state_write の atomic 化 (temp → mv)

| 分類 | 観点 | 優先度 |
|---|---|---|
| 正常系 | write → get roundtrip | カバー済み (state.bats:10) |
| 異常系 | jq 失敗時に state ファイルが残らない (現行は空/部分ファイルが残る) | must |
| 異常系 | jq 失敗時に temp ファイルも残らない | should |
| 状態遷移 | 同一 repo/issue への2回目 state_write が上書き成功 (mv の冪等性) | should |
| 回帰 | state_write 失敗 → cmd_run が container kill + 非0 | カバー済み (cli.bats:51) |
| 回帰 | state_path 命名規約の不変 | カバー済み (roundtrip) |

## 2. phase_design の doc_path 実在チェック

| 分類 | 観点 | 優先度 |
|---|---|---|
| 異常系 | doc_path が指すファイルが AP_WORKDIR に存在しない → phase_design 非0 + ap_log | must |
| 境界値 | doc_path が空文字列 (schema の string 型は通過) → 非0 | should |
| 正常系 | doc_path 実在時は既存フロー通過 (mock が doc ファイルを作る形へ更新) | must |
| 回帰 | 既存 phase_design 4テスト (approve / fix-loop / reject / malformed) 緑維持 | must |
| フレームワーク結合 | jq スキーマ検証は実 jq 経由 (mock は claude のみ) | カバー済み (既存構成) |

## 3. gh_question_rounds / gh_issue_context のテスト追加

| 分類 | 観点 | 優先度 |
|---|---|---|
| 正常系 | question マーカー付き2件 + 通常1件 → rounds = 2 | must |
| 境界値 | コメント0件 → rounds = 0 | should |
| 正常系 | gh_issue_context が {title, body, comments:[{author, body}]} 形状を返す | must |
| フレームワーク結合 | mock gh が --jq フィルタを実 jq で評価する構成 (jq フィルタ文字列自体を検証。値を echo するだけの mock では関数ロジックを検出できない) | must |
| 異常系 | gh 失敗時に非0 伝播 (呼び出し側は set -e 下) | could |

## 4. state/logs ディレクトリ chmod 700 (コミット済み cdc3ae3)

| 分類 | 観点 | 優先度 |
|---|---|---|
| 正常系 | state dir / logs root が 700 | カバー済み (state.bats / cli.bats 新テスト) |
| 状態遷移 | 既存 755 ディレクトリが再実行で 700 に矯正 (chmod は mkdir -p 既存時も走る) | could |

## must まとめ (最低限の安全網)

1. jq 失敗時に state ファイルが残らない
2. doc_path 不在 → phase_design 非0
3. doc_path 実在 → 既存フロー通過 (既存4テスト緑維持を含む)
4. gh_question_rounds: マーカー2件+通常1件 → 2 (実 jq 評価 mock)
5. gh_issue_context: 出力 JSON 形状検証 (実 jq 評価 mock)
