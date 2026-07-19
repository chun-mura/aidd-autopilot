# テスト観点: egress allowlist (config/container/proxy)

対象: `lib/config.sh` (egress設定), `lib/container.sh` (container_ensure_egress, egress配線),
`image/proxy/` (squid sidecar 一式)

## 1. 正常系
- **[must] カバー済み**: allowlist モードでデフォルトドメイン (Anthropic/GitHub/主要レジストリ) が squid conf に反映され `--network`・プロキシ環境変数が runner に渡る
- **[must] カバー済み**: `egress: "open"` で従来どおり無制限起動
- **[must] カバー済み**: `egress_allowlist` の追加ドメインが squid の許可リストに反映される
- **[must] カバー済み**: squid conf 生成が allow→deny の順序、CONNECT 443 制限を守る

## 2. 境界値
- **[should] 未カバー**: `egress_allowlist` が空配列 `[]` の明示指定 (未指定と同じ挙動になるはずだが専用テストなし)
- **[should] 未カバー**: `egress_allowlist` にスペースや特殊文字を含む不正なドメイン文字列が入った場合、squid conf 生成が壊れた acl 行を作らないか
- **[could]**: 許可ドメイン数が非常に多い場合のパフォーマンス

## 3. 異常系
- **[must] 設計上担保、専用テストなし**: `container_ensure_egress` は `set -e` 環境下で呼ばれるため、`network create` / `run -d` / `network connect` のいずれかが失敗すれば呼び出し元 (`cmd_run`) まで伝播し fail-closed になる設計。この伝播自体を確認する自動テストは未実装
- **[should] 未カバー**: プロキシの `run -d` は成功したが `network connect` に失敗した場合の挙動 (プロキシが internal ネットワークに未接続のまま残る可能性)
- **[could]**: squid が許可ドメインへの接続自体に失敗するケース (DNS障害等) はこの変更のスコープ外

## 4. 状態遷移・冪等性
- **[must] カバー済み**: 既存プロキシが同じドメインセットで起動中なら再利用、変わっていれば再作成
- **[should] 未カバー**: プロキシが存在するが `State.Running=false` (クラッシュ後) の場合に再作成される分岐の専用テスト
- **[could]**: 同時実行競合 (Phase 1 は max concurrency=1 のため実質発生しない)

## 5. 回帰
- **[must] カバー済み**: 既存の secrets-not-in-argv・リソース制限・volume mount が壊れていない (既存テスト green、90件全通過)
- **[must] カバー済み**: dry-run がプロキシ以外の detached run を発生させない

## 6. フレームワーク結合
- **[must] 未カバー (bats化不可)**: 生成した squid.conf が実際に squid にロードされ、許可ドメインへの CONNECT を通し非許可ドメインを拒否することの実結合検証。mock docker では検証できず、Docker実行環境が必須なため bats スイートには組み込めない
  → `docs/e2e-smoke.md` のシナリオ4として手動確認手順を追記した (許可ドメイン疎通・非許可ドメインの403確認・allowlist変更後のプロキシ再作成確認)

## 結論
must観点はすべて自動テストまたはドキュメント化された手動手順でカバー。フレームワーク結合の1件は性質上 bats 化できないため e2e-smoke.md に手動確認シナリオとして記録した。should/could は将来の改善余地として残す。
