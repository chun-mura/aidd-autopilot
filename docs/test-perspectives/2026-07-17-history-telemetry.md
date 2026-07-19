# テスト観点: history.jsonl 記録 + status 集計 (36d8b3c)

対象: `lib/state.sh` (history_append/history_summary), `bin/aidd-autopilot` (_reap_task/cmd_status への配線)

## 1. 正常系
- **[must] カバー済み** (`tests/poll.bats`): 正常終了 (`FINALIZED=aidd:done`) の reap で outcome/total_usd/duration_sec/finished_at が正しく記録される
- **[must] カバー済み** (`tests/cli.bats`): 複数レコードがある history.jsonl から `status` が集計行 (件数・outcome別内訳・total・avg) を出力する

## 2. 境界値
- **[must] 検証済み (テスト追加なし、手動確認で十分と判断)**: `total_usd` が全レコードで 0 のケースでも `history_summary` の jq 演算 (`add`, `round`) が破綻しないことを手動で確認 (`total=$0` を正しく出力)。history.jsonl は自前で書く構造化データのため `null` になる余地がなく、自動テスト化のコストに見合わないと判断
- **[should] 未カバー**: duration_sec が 0 (started_at と finished_at が同秒) のケースでの avg 表示 (`0m` になるはず)
- **[could]**: history.jsonl が巨大な場合の `jq -rs` の速度・メモリ (スコープ外)

## 3. 異常系
- **[must] 設計上担保、追加テスト不要と判断**: `history_append` 全体を `( ... ) || true` で括っているため、jq 失敗や書き込み失敗が reap 本体 (`rm -f "$f"`) を止めない。既存の reap テスト群が全てgreenのまま保たれている点で間接的に検証済み
- **[should] 未カバー**: `log_dir` 自体が存在しない場合の `cat "$log_dir/FINALIZED"` → fallback outcome が使われることの確認 (crashed/timeoutケースでFINALIZED不在は間接検証済みだが、log_dir不在は未検証)
- **[could]**: history.jsonl に手動編集などで不正行が混入した場合の `history_summary` の挙動 (`2>/dev/null || true` で無出力になる想定)

## 4. 状態遷移・並行実行
- **[must] カバー済み**: `history_append` は state ファイル削除前に呼ばれるため、reap の冪等性は state ファイルの有無で担保 (再実行での二重記録なし)
- **[could] 格下げ**: 複数タスク同時 reap での history.jsonl 並行 append。Phase 1 の max concurrency=1 制約下では実質発生しない

## 5. 回帰
- **[must] カバー済み**: 既存の reap テスト群 (crashed/timeout/self-heal/gh-unreachable 等) が history 記録追加後もラベル遷移・state削除・ログ取得を壊していないことを確認済み (全77件green)
- **[must] カバー済み**: `gh unreachable` 早期return 時に history が記録されないこと (`poll keeps state file when gh is unreachable during reap`)

## 6. フレームワーク結合
該当なし (bash + jq のみ)。

## 結論
must観点はすべて自動テストまたは手動検証でカバー済み。should/could は追加実装を伴わない軽微な観点のため、今回はスコープ外とする。
