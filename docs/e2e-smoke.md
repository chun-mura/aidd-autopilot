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

## シナリオ 4: egress allowlist が実際に機能するか (squid 実結合)

bats は mock docker で config/container の配線のみ検証しており、生成した
squid.conf が実際に CONNECT を許可/拒否するかは未検証。`scripts/build-image.sh`
でイメージをビルドした環境で以下を確認する。

1. シナリオ1などで通常タスクを1件実行し、`aidd:done` まで到達すること
   (許可ドメイン: Anthropic API・GitHub・npm への疎通が塞がれていないことの確認)
2. 実行中のコンテナ内 (または同ネットワークの適当なコンテナ) から
   `curl -x http://aidd-autopilot-proxy:3128 https://example.com` を叩き、
   squid が 403 (Forbidden) を返すこと (許可外ドメインが遮断される確認)
3. `docker logs aidd-autopilot-proxy` に許可/拒否のアクセスログが出ていること
4. `config.json` に `"egress_allowlist": ["example.com"]` を追加して
   `aidd-autopilot run` を再実行し、同じ `curl` が通ること
   (プロキシが新しい allowlist で再作成されることの確認)

## 各シナリオ共通の確認

- `usage.json` にコストが記録されている
- コンテナが残っていない (`docker ps -a` が空)
- 状態ファイル (`~/.aidd-autopilot/state/`) が残っていない
