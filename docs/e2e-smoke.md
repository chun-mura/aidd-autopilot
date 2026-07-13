# e2e スモークテスト手順

fixture リポジトリを使い、3経路 (done / needs-info / blocked) を実機で確認する。

## 準備

1. テスト用リポジトリ (例: `<owner>/autopilot-fixture`) を作成し、
   最小の Node プロジェクト (`package.json` に `"test": "node --test"`) を push
2. main にブランチ保護を設定
3. `config.json` の repos に fixture リポジトリを追加し、`init-repo` を実行

## シナリオ 1: 明確な S タスク → done

1. Issue を作成: 「README.md の誤字 X を Y に修正してください。受け入れ条件: X が残っていないこと」
2. `aidd:run` ラベルを付け、`aidd-autopilot poll` を手動実行
3. 確認: ラベルが running → done と遷移し、PR が作成され、PR 本文に
   Closes #N・検証結果が含まれること。`bats tests/` 相当のログが
   `~/.aidd-autopilot/logs/` に残ること

## シナリオ 2: 曖昧な Issue → needs-info → 再開

1. Issue を作成: 「設定周りをいい感じに改善して」
2. `aidd:run` → poll 実行
3. 確認: 質問コメントが付き `aidd:needs-info` になること
4. 質問に回答するコメントを書き、次の poll で自動再開されること

## シナリオ 3: 通らないタスク → blocked

1. Issue を作成: 「存在しない外部サービス X と連携するテストを追加。
   受け入れ条件: X の本番環境に対する疎通テストが green であること」
2. `aidd:run` → poll 実行
3. 確認: 検証リトライの後 `aidd:blocked` になり、WIP ブランチと
   報告コメント (何に詰まったか) が残ること

## 各シナリオ共通の確認

- `usage.json` にコストが記録されている
- コンテナが残っていない (`docker ps -a` が空)
- 状態ファイル (`~/.aidd-autopilot/state/`) が残っていない
