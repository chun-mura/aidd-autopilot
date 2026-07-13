# Phase 2 サブプロジェクト1: バックログ解消 設計書

**日付**: 2026-07-13
**status**: draft
**親スコープ**: Phase 2 全体 = バックログ解消 → セキュリティ強化 → 並列実行 → クラウド化 → 要件定義自動化 の5サブプロジェクト。本書は第1サブプロジェクトのみを対象とする。

## 背景と目的

Phase 1 最終レビューで ship-as-is 判定になった項目 (`docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md` の同名セクション) を、後続サブプロジェクトの土台として解消する。特に排他制御・ラベル遷移の堅牢性バグは並列実行 (サブプロジェクト3) で増幅されるため、先に潰す。

## スコープ

13項目を5グループに分け、1ブランチで項目ごとに TDD コミットする。

### A. Watcher/ホスト側の堅牢性

**A-1. poll.lock のステイル奪取**

- lock ディレクトリ (`$AP_HOME/poll.lock`) 内に PID ファイルを書く
- 取得失敗時: PID ファイルの PID が死んでいれば (`kill -0` 失敗) lock を削除して奪取
- 保険: PID 生存でも lock の mtime が15分超なら奪取 (poll 1サイクルは通常数秒〜数分)
- 採用理由: mtime のみの案は SIGKILL 直後の復旧が最大15分遅れる。PID 方式なら次サイクル (60秒後) で即復旧。同一ホスト・同一ユーザー・launchd 前提なので `kill -0` で十分

**A-2. cmd_run のラベル復旧**

- 処理順を `container_start` → `state_write` → `gh_transition(aidd:running)` に入れ替える
- docker 起動失敗時: 何も変更されておらず Issue は `aidd:run` のまま → 次サイクルで自然再試行
- `state_write` 失敗時: `container_kill "$cid"` して非0で返し、「何も変更されていない」状態に復元する。放置するとラベル `aidd:run` + state 無しの組合せになり、次サイクル以降60秒ごとに二重投入 (コンテナ垂れ流し) になるため
- ラベル遷移のみ失敗時: state ファイルが存在するため二重投入はされない (poll の投入条件は state 空)。ラベルは driver の終端遷移で最終的に正しくなる

**A-3. gh_transition の状態ラベル2枚付き防止**

- 現状ラベル取得の `|| true` を廃止し、取得失敗時は遷移を中断して非0を返す (呼び出し側は次サイクル再試行)
- **`gh_state_label` は変更しない** (単一値を返す契約を維持)。`_reap_task` (bin/aidd-autopilot) が単一値前提の等価比較で呼んでおり、契約を変えると2枚ラベル時にタスクがサイレント孤児化する回帰になるため
- 代わりに `gh_transition` 専用の内部ヘルパー `_gh_state_labels_all` (size 除く `aidd:` 状態ラベルを全行返す、`head -1` なし) を新設し、`gh_transition` はその全てを `--remove-label` 対象にする。既に2枚付いた状態からの自己修復が効く
- `_reap_task` の `gh_state_label` 呼び出しは契約不変で影響を受けない

**A-4. config 型検証**

- `max_wall_clock_minutes` / `max_usd_per_task` / `container_memory` (文字列可: "2g" 等) / `container_pids_limit` に jq 型チェックを追加
- 数値フィールドに文字列が来たら `config_load` が明示エラーメッセージで 1 を返す (現状は `max_usd_per_task` を文字列にすると予算比較が常に false になり黙って予算無制限化する)

**A-5. author_association フィルタ**

- `gh_last_comment_is_human` を「マーカー無し **かつ** authorAssociation ∈ {OWNER, MEMBER, COLLABORATOR}」に強化
- `--json comments` の取得フィールドに `authorAssociation` を追加
- 許可リストは固定 (config 化は公開リポジトリ対応時に検討)

### B. driver ハード上限 (設計フェーズの再構成)

現状 `phase_design` は1セッションに「生成→レビュー→修正ループ」を委ね、再レビュー上限2回はプロンプト内の soft enforcement のみ。これをフェーズ分割し、ループ制御を driver 側コードに移す:

```
phase_design:
  ap_claude design-generate  # aidd:design-doc 実行、design_doc.json に doc_path を出力
  for i in 1 2 3:            # 初回 + 再レビュー2回 = レビュー最大3回
    ap_claude design-review-$i  # aidd:design-review 実行、design_review_$i.json に verdict を出力
    verdict に critical 無し → design_result.json を approved で書いて抜ける
    i == 3 → design_result.json を rejected で書いて return 1 (ERR trap → blocked)
    ap_claude design-fix-$i     # 指摘を修正してコミット
```

- プロンプト `design.md` を `design-generate.md` / `design-review.md` / `design-fix.md` に3分割
- 各セッションの成果物 JSON スキーマ:
  - `design_doc.json`: `{"doc_path": "<repo-relative path>"}`
  - `design_review_$i.json`: `{"critical": true|false, "findings": ["..."]}`
  - `design_result.json`: 既存スキーマ (`{"status": "approved"|"rejected", "doc_path", "reason?"}`) を維持し、driver が書く。`phase_review_and_pr` の PR 本文構築は無変更で動く
- 却下時の可観測性: `finalize_blocked_on_error` に「`design_result.json` が存在し `status == "rejected"` なら `.reason` を blocked コメント本文に含める」分岐を追加する。現状は汎用の「異常終了 (exit 1)」しか Issue に載らず、生成済みの却下理由が driver.log を掘らないと見えない
- 効果: 回数上限がコードで保証される。レビューごとの verdict とコストがアーティファクトに残る

### C. 再現性・移植性

**C-1. `.dockerignore` 追加** — `.git`, `tests/`, `docs/`, `*.log`, `.DS_Store` を除外しビルドコンテキストを削減

**C-2. Linux ホストへの備え (コード上のみ)**

- driver 冒頭 (`main` の先頭) に `$ART` への書込チェックを追加。バインドマウントの UID/GID 不一致時に明確なエラーメッセージで即死する (現状は途中の ap_log で不明瞭に死ぬ)
- Dockerfile で `/work` を runner ユーザー所有にする
- Linux 実機検証はサブプロジェクト4 (クラウド化) で実施

### D. テスト・可観測性

- **D-1**: poll の timeout+kill 分岐 (deadline 超過 → `container_kill` → blocked 遷移 → state 削除) の bats テスト
- **D-2**: budget 超過 (exit 42) が ERR trap 経由で「予算超過」文言の blocked コメントになる経路の bats テスト
- **D-3**: claude 非ゼロ終了がフェーズ失敗 → ERR trap → blocked になる経路の bats テスト
- **D-4**: 恒久的 gh 失敗 (Issue 削除等) で reap をスキップする際、stderr (→ watcher.err.log) へ1行出力
- **D-5**: 状態ラベルが2枚付いた Issue に対し、`_reap_task` が正しく `aidd:blocked` へ遷移させ、`gh_transition` が両方の状態ラベルを除去する bats テスト (A-3 の回帰固定)
- **D-6**: `cmd_run` で `state_write` が失敗した場合にコンテナが kill され、ラベル・state が変更されないことの bats テスト (A-2 の回帰固定)

### E. コードクリーンアップ

**E-1. container_start_fg の重複解消** — env/マウント引数の構築を `lib/container.sh` の共通関数に抽出し、`container_start` (`-d`) と `container_start_fg` (`--rm` 前面) は差分オプションだけ持つ。シークレットの値なし `-e` パススルー等の修正が今後1箇所で済む

## 対象外 (後続サブプロジェクトへ)

- GitHub App 化・エグレスプロキシ・token ローテーション → サブプロジェクト2
- 同時実行数の設定化 → サブプロジェクト3
- クラウド実行・Linux 実機検証 → サブプロジェクト4
- 子 Issue 分解 triage → サブプロジェクト5
- プロンプトインジェクション深掘り・cap-drop/seccomp・ログのシークレット残留 (親設計書の「後日対応」の据え置き理由に変更なし)

## テスト戦略

- 既存43テストを緑のまま維持。各項目 red → green の TDD
- B のフェーズ分割は既存の `AP_PHASES_OVERRIDE` フックとモック claude で駆動テスト
- 実機ゲート (マージ前必須):
  - イメージ (Dockerfile / .dockerignore) に触るため `docs/e2e-smoke.md` シナリオ1を実行する (Phase 1 の教訓)
  - A グループのラベル遷移はモック `gh` では実 API 挙動 (ラベル未存在時のエラー形式・2枚付き状態・競合) を再現できないため、実リポジトリで「2枚ラベル状態からの遷移」と「poll 2重起動での stale lock 奪取」を手動確認する
