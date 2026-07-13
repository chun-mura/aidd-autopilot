# aidd-autopilot 設計書

**日付**: 2026-07-12
**status**: approved (Phase 1 スコープ)

## 背景と目的

aidd (設計・レビュー・運用強制) + superpowers (実装ワークフロー) により、Claude Code セッション内の開発品質は仕組み化できた。次の段階として、Claude Code の実行環境を隔離コンテナに閉じ込めて自動承認 (`--dangerously-skip-permissions`) で走らせ、人間の介在なしに GitHub Issue から Pull Request までを自動化する。

人間の役割は「Issue を書く」「エージェントからの質問に答える」「PR をレビューしてマージ判断する」の3点に絞る。

## スコープ

### Phase 1 (本設計の対象)

- タスク投入 (GitHub Issue) → PR 作成までの自動化。マージ判断は人間
- 実行環境はローカル Mac 上の使い捨てコンテナ
- 直列実行 (同時実行コンテナ数 = 1)

### 将来スコープ (本設計では作らない、布石のみ)

- 要件定義からの自動化 (曖昧な目標 Issue → 子 Issue への分解)
- クラウド VM/コンテナでの実行
- 並列実行

### 対象外

- 自動マージ
- Windows ホスト対応

## リポジトリ方針

aidd 本体とは**別リポジトリ** (本リポジトリ) とする。aidd は Claude Code の中で動くプラグイン資産、autopilot は Claude Code を外から起動するインフラであり、配布方法もライフサイクルも異なる。接点は「コンテナイメージに aidd/superpowers プラグインをインストールし、パイプラインから `/aidd:design-doc` 等を呼ぶ」だけの薄い依存関係。

## 全体アーキテクチャ

```
[GitHub Issues] ←──ポーリング(gh CLI)── [Watcher (Mac常駐, launchd)]
      ↑                                        │ ラベル検知でコンテナ起動
      │ 質問/進捗/結果コメント                   ▼
      │                              [使い捨てコンテナ (タスクごと)]
      │                               ├─ Runnerイメージ: git/gh/Claude Code
      │                               │   + aidd/superpowers プリインストール
      │                               ├─ Pipeline Driver: triage→設計→実装→検証→PR
      │                               └─ 認証情報: 起動時に環境変数で注入
[Pull Request] ←──push/PR作成──────────┘

[ホスト側: タスクログ/トランスクリプト保存]
```

## コンポーネント

### 1. Watcher (ホスト常駐)

- launchd で定期起動する軽量スクリプト。`gh` CLI で対象リポジトリの `aidd:run` ラベル付き Issue をポーリング (60秒間隔程度)
- 検知したらコンテナを起動し、Issue ラベルを `aidd:running` に付け替える
- `aidd:needs-info` の Issue に人間の返信が付いたら `aidd:run` に戻して再投入
- タスク全体のウォールクロック上限 (デフォルト2時間、設定可能) を監視し、超過時はコンテナごと停止して blocked 処理
- Webhook サーバは立てない (Mac に受信ポートを開けない)

### 2. Runner イメージ (コンテナ)

- Claude Code + aidd + superpowers プラグイン + git/gh を焼き込んだイメージ
- 対象リポジトリのツールチェーン (node, python 等) はイメージに含めるか、リポジトリの devcontainer 定義があればそれを利用
- タスク1件 = コンテナ1個。終了後に破棄し、タスク間の状態汚染をゼロにする
- 認証情報は一切焼き込まない

### 3. Pipeline Driver (コンテナ内)

- ヘッドレス Claude Code (`claude -p --dangerously-skip-permissions`) を段階的に呼ぶシェルスクリプト
- フェーズごとに別セッションとして実行し、成果物はファイル (設計書、triage 判定 JSON 等) で受け渡す
- 1つの巨大セッションにしない理由: コンテキスト肥大の防止と、フェーズ単位の失敗判定・リトライ

### 4. 認証注入

- ホストの `~/.aidd-autopilot/config` (chmod 600) から GitHub token・Anthropic 認証をコンテナ起動時に環境変数で渡す
- Anthropic 認証はサブスクリプションの OAuth トークン (`claude setup-token`) / API キーの両対応、設定で切替

## タスクライフサイクル

Issue のラベルがそのまま状態機械になる。GitHub を見れば全タスクの状態が分かり、Watcher の再起動・クラッシュ後も状態が失われない。

```
aidd:run ──→ aidd:running ──→ aidd:done      (PR作成成功、PRリンクをコメント)
                │
                ├──→ aidd:needs-info          (曖昧さ検知→質問コメントを投稿して停止)
                │        │ 人間が返信
                │        └──→ aidd:run        (Watcherが検知して再投入、回答を文脈に含める)
                │
                └──→ aidd:blocked             (実行中に詰まり→報告コメント+部分成果を残して停止)
```

## フェーズ構成と品質ゲート

品質ゲートの深さはタスク規模で切り替える。

1. **Triage** — Issue 本文+コメント履歴を読み、以下を判定して JSON で出力
   - 曖昧さ判定: 実装が分岐するレベルの不明点があれば質問リストを生成して `needs-info` へ
   - 規模判定: S / M / L。人間が `aidd:size-*` ラベルで事前指定していればそれが優先
2. **設計 (M/L のみ)** — `/aidd:design-doc` で設計書生成 → `/aidd:design-review` でレビュー。重大指摘は修正して再レビュー (上限2回)。S はスキップ
3. **実装** — superpowers の TDD ワークフローに従う。ブランチ名は `aidd/issue-<番号>`
4. **検証** — `/aidd:test-perspectives` で観点洗い出し (M/L)、テスト+lint+ビルド実行。失敗したら修正リトライ (上限3回)。上限到達で blocked へ
5. **自己レビュー + PR 作成** — aidd:reviewer で成果物検収 → PR 作成。PR 本文に Issue リンク・規模判定・設計書リンク・テスト結果を記載し、人間レビューの判断材料にする

## 失敗処理

着手前の曖昧さチェックと実行中の詰まり検知の両方を備える。

**着手前 (needs-info)**:

- Triage で曖昧さが閾値を超えたら着手せず Issue に質問コメントを返す
- 人間の返信で再開。過去の質問と回答を含めて再 triage
- 2往復しても解消しなければ「対話で要件を固めてから再投入」とコメントして blocked 扱い

**実行中 (blocked)**:

- 遷移条件: 検証リトライ上限 (3回) 到達 / ウォールクロック上限超過 / Claude Code の異常終了 (認証切れ・レート上限含む)
- 遷移時は WIP ブランチを push し、「どこまで進んだか・何に詰まったか・人間に何をしてほしいか」を Issue にコメントしてから停止
- レート上限起因は区別して報告し、時間を置いた自動再試行 (1回) を挟む

## セキュリティ (段階的強化)

| | Phase 1 (まず動かす) | Phase 2 (運用しながら強化) |
|---|---|---|
| 隔離境界 | コンテナ (Docker/OrbStack) | 必要に応じ Lima/Tart VM へ差替可能な起動抽象 |
| GitHub 認証 | fine-grained PAT (対象リポジトリの contents+PR 書込のみ、有効期限付き) | GitHub App 化 (タスクごとに短命の installation token 発行) |
| main 保護 | ブランチ保護ルールで main 直 push 禁止 (リポジトリ側設定、初日から) | 同左 + PR 必須レビューの徹底 |
| ネットワーク | 制限なし (コンテナのデフォルト) | エグレスプロキシで allowlist (github.com / api.anthropic.com / パッケージレジストリのみ) |
| 認証情報の扱い | ホスト設定ファイル (chmod 600) から起動時に環境変数注入。イメージ・ログに残さない | 同左 + token ローテーション手順 |

初日から守る不変条件:

1. 認証情報をイメージに焼かない
2. main に直 push できる token を渡さない

隔離技術は Phase 1 はコンテナを採用する。守りたいもの (ホストのファイルシステム・認証情報・他リポジトリ) はコンテナ境界でカバーでき、起動が速く並列化も軽い。厳密なカーネル分離が必要になったら Lima/Tart VM に差し替えられるよう、コンテナ起動部分は抽象化しておく。

## 観測性

- タスクごとにホスト側 `~/.aidd-autopilot/logs/<repo>/<issue番号>-<タイムスタンプ>/` にログ一式を保存: フェーズごとのトランスクリプト、triage 判定 JSON、テスト実行結果、コンテナの stdout/stderr
- Issue コメントは**状態遷移時のみ** (needs-info / blocked / done)。コメント過多で Issue を汚さない
- `aidd-autopilot status` コマンドで実行中タスク・直近の結果を一覧表示
- トークン消費量をタスクごとに記録し、タスクあたり消費上限 (設定可能) で暴走を止める

## テスト戦略

- Watcher・Pipeline Driver のスクリプトはユニットテスト (bats 等、aidd の hooks と同様の方式)
- e2e: テスト専用の fixture リポジトリにシード Issue (明確な S / 曖昧 / 大規模 M-L の3種) を投入し、needs-info 遷移・PR 作成・blocked 遷移の全経路を検証
- `--dry-run` モード: triage まで実行して判定結果だけコメントし、実装はしない。本番リポジトリへ導入する際の安全確認用

## Phase 2 以降への布石 (今回は作らない)

- **クラウド化**: 同一 Runner イメージをクラウドランナーで起動するだけ。Watcher はローカル常駐のまま、または GitHub Actions の cron/webhook に置き換え可
- **要件定義からの自動化**: 「曖昧な目標 Issue → 子 Issue への分解」を行う triage 上位フェーズの追加
- **並列実行**: Watcher の同時起動コンテナ数上限を設定可能にする (Phase 1 は 1 で固定)

### Phase 1 最終レビューで ship-as-is 判定になった項目

いずれも Phase 1 の動作を妨げないため据え置いたが、Phase 2 着手時にまとめて解消する。

**セキュリティ・堅牢性**
- `author_association` (OWNER/MEMBER/COLLABORATOR) で needs-info 再開をフィルタ (issue JSON に author は取得済み)
- poll.lock のステイル奪取 (PID 生存確認 or mtime 超過で奪う)。現状 SIGKILL/再起動で恒久停止し無音
- `cmd_run`: docker 起動失敗時のラベル復旧 (起動+状態ファイル書込成功後に `aidd:running` へ遷移、または失敗時 `aidd:run` へ戻す)
- config 型検証 (`max_usd_per_task` を文字列で書くと予算比較が常に false になる)
- `gh_transition`: 一時障害時に状態ラベルが2枚付く可能性 (ラベル取得の `|| true` に起因)

**再現性・移植性**
- `.dockerignore` 追加 (ビルドコンテキスト削減)
- Linux ホスト移植時の `/work` 所有権とバインドマウント書込確認

**テスト・可観測性**
- timeout+kill 分岐の e2e テスト
- budget 超過 (exit 42) の trap 経路のテスト
- claude 非ゼロ終了の経路テスト
- 恒久的な gh 失敗 (Issue 削除等) で reap をスキップする際、watcher.err.log へ1行出す

**コードクリーンアップ**
- `container_start_fg` が `container_start` の環境変数配線を重複させている (drift の温床)
- 設計フェーズの再レビュー上限・予算はプロンプト内の soft enforcement のみ (ハードな上限ではない)

## セキュリティレビュー (2026-07-13)

Phase 1 実装完了後に脅威を洗い出した (Docker のカーネル影響、Issue/PR 操作、その他)。
最も効いている防御線は不変条件の **「main 直 push 禁止 + マージは人間ゲート」** で、
これがプロンプトインジェクション成立時でも「未マージのブランチ/PR まで」に被害を封じている。

### 即対応 (計画: `docs/superpowers/plans/2026-07-13-security-hardening.md`、**対応済み 2026-07-13**)

「今の環境 (macOS/Phase 1) で効果があり、低コストで、Phase 2 インフラや設計変更に依存しない」もの:

1. **argv シークレット露出** — `-e "GH_TOKEN=$AP_GH_TOKEN"` は `ps`/`docker inspect .Args` からトークンが読める。値なし `-e GH_TOKEN` パススルーに変更 → 対応済み (`container_start`/`container_start_fg`)
2. **コンテナリソース上限 + no-new-privileges** — `--memory`/`--pids-limit` は macOS の Docker VM でも資源枯渇 DoS を防ぐ。`no-new-privileges` は無料の多層防御。`--cap-drop`/seccomp は必要権限のテストが要るため下記「後日」へ → 対応済み (config キー `container_memory`/`container_pids_limit` で上書き可)
3. **サプライチェーンのバージョン pin** — base image (digest) と claude-code (version) を固定。plugin marketplace は pin 機構がないため残存リスクとして明記 → 対応済み (plugin の残存リスクは Dockerfile コメントに記録)

### 後日対応 (理由付き)

- **プロンプトインジェクション (深掘り)**: Issue/コメント本文が `--dangerously-skip-permissions` の agent に直接渡る構造は設計内在。Phase 1 は人間マージゲート + private リポジトリ前提で緩和。完全な封じ込めは下記エグレス制限とセット (Phase 2)
- **`author_association` フィルタ**: 公開/多人数リポジトリでのみ問題。Phase 1 は private/信頼コメント投稿者前提で README に明記済み。公開対応を足す段で実装
- **`--cap-drop ALL` + seccomp/AppArmor プロファイル**: agent が必要とする capability の洗い出しとテストが要る。Linux ホスト移行時 (VM 緩衝が消える時) にまとめて。macOS Phase 1 では Docker Desktop/OrbStack の内側 VM 境界がホストカーネルを守っている
- **エグレス allowlist プロキシ** (上表の Phase 2 セキュリティ強化に既載): インジェクション成立時のデータ持ち出しを塞ぐ。Phase 2 インフラ
- **ログへのシークレット残留**: `container_capture_logs` が `docker logs` を丸ごと保存。agent が token を print すると平文で残る。agent の出力自体は制御不能なため、ログディレクトリの権限管理で緩和する方針 (後日)
- **停止コンテナのシークレット残留窓**: reap での削除が次の poll サイクルまで遅延し、その間 `docker inspect` で env が読める。レビュー済み・Phase 1 では許容
- **マーカー偽装 / `gh_question_rounds` 部分一致**: DoS (再開停止/早期 blocked) どまりで権限昇格ではない。上の堅牢性バックログに関連項目あり

## 検討済みの代替案

- **GitHub Actions ベース**: 自前インフラ不要だが、ローカル Mac で Phase 1 という方針と合わず、実行時間上限・カスタマイズ制約がある。将来 Runner イメージを流用する1オプションとして吸収可能
- **常駐 VM + 内部キュー**: VM 管理は単純だがタスク間で環境が汚れ、並列化しにくく、隔離保証が弱い
- **aidd リポジトリへの同居**: プラグイン配布とインフラのライフサイクルが結合するため不採用
