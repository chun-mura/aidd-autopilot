# aidd-autopilot モジュラーコア設計書

**日付**: 2026-07-31
**status**: proposed
**対象**: aidd-autopilot の責務分離と、将来の Issue 管理・実行基盤・モデル差し替えに耐えるコアへの再構成

## 背景

現行の aidd-autopilot は、GitHub Issue の受付と状態遷移、Docker の隔離実行、Claude Code による開発フロー、PR 作成、予算・履歴管理、macOS 常駐を一つの Bash アプリケーションで担う。ホスト側 watcher とコンテナ側 runner の双方が GitHub のラベルとコメントを変更するため、状態機械の所有者が二重化している。

本格利用前で後方互換性の制約が小さい今、GitHub・Docker・Claude Code を最初の実装として維持しながら、コアをそれらから切り離す。

## 目的

- controller をタスク状態・通知・予算・履歴の唯一の所有者にする。
- runner を隔離された workflow 実行者に限定し、Issue 状態を直接変更させない。
- versioned artifact 契約だけで controller と runner を接続する。
- GitHub、Docker、Claude Code を交換可能な adapter に閉じ込める。
- 構成を安定後に独立リポジトリとして配布できるようにする。

## 対象外

- 自動マージ
- 非メンバーコメントを model context として採用する運用
- GitHub、Docker、Claude Code 以外の adapter の初回実装
- クラウド runner、並列スケジューリング、学習済み判断モデルの初回実装
- 既存の aidd / superpowers プラグイン自体の再設計

## アーキテクチャ

最初は単一リポジトリのモジュラーモノレポとして実装する。各 package は明確な公開 API、独立テスト、独立バージョンを持ち、互換性のある artifact 契約を維持する。

```text
GitHub Adapter ─┐
                ▼
        ┌──────────────┐      RunRequest      ┌──────────────┐
        │  Controller  │ ───────────────────► │    Runner    │
        │ queue/state  │                      │ isolated exec│
        │ budget/events│ ◄─────────────────── │ workflow host│
        └──────┬───────┘       RunResult       └──────┬───────┘
               │                                      │
               ▼                                      ▼
       Issue / PR notifications                 Workflow Pack
       History / audit trail                    phase definitions
```

### Controller

controller は以下の唯一の所有者である。

- タスクの受付、キュー、ロック、実行割当
- 状態機械、再試行回数、指数バックオフ、時間・予算上限
- GitHub Issue のラベル遷移、コメント投稿、PR 完了通知
- 実行履歴、イベント、監査情報
- runner 起動と `RunResult` の schema 検証

controller は workflow の内部順序や Claude Code のコマンドを知らない。

### Runner

runner は `RunRequest` を検証し、指定された workflow を別 UID の子プロセスで実行して artifact と `RunResult` を原子的に確定する。workflow 子プロセスには artifact ディレクトリを渡さず、標準入力には検証済み request から `workspace.artifact_dir` を除いた JSON だけを渡す。子の cwd が artifact root 配下にならないようにし、子へ継承する環境変数と起動引数からも artifact root の参照を除く。子は標準出力へ `{"protocol_version":1,"kind":"event"|"result","payload":...}` の JSON Lines を返し、runner 親が envelope と payload の schema / `run_id` を検証して event を追記する。正常終了と唯一の result を確認した後、runner 親だけが manifest と result を一度だけ finalize する。manifest は `manifest.<sha256>.json` として no-clobber 公開し、file と digest を含む `result.json` だけを commit marker とする。競合時は `result.json` の公開を `EEXIST` で失敗させ、既存の manifest/result 組を変更しない。非 JSON、不正 event / result、result 欠落・重複、result 後の出力、非 0 終了、`limits.max_wall_clock_seconds` 超過はいずれも schema-valid な `blocked` result へ収束させる。runner は GitHub Issue のラベル・コメントを変更せず、PR も作成しない。workflow は branch と PR の title / body を `RunResult` に記録し、host branch broker が origin/current branch/result branch を照合して exact refspec だけを push した後、controller が PR 作成、完了通知、状態遷移を行う。

controller は host artifact root を run ごとに owner-only（mode `0700`）で作成する。Docker には request file だけを read-only bind し、host artifact root は mount しない。コンテナ内の root coordinator は mode `0700` の private tmpfs に finalize し、workflow を UID 1000 で起動する。終了後、Docker adapter は一時領域へ copy した manifest と全 entry の digest を検証し、no-clobber で host 側へ公開する。controller は PR 作成前に host 側 manifest を再検証する。

### Workflow pack

workflow pack は triage、設計、実装、検証、レビューの定義を持つ。各フェーズは成果物 schema、最大再試行回数、品質ゲートを宣言する。GitHub・Docker・特定モデルの API を参照しない。初期実装の `aidd` workflow pack は aidd / superpowers を Claude Code executor 経由で利用する。

### Adapter と platform

- GitHub adapter: Issue 取得、ラベル・コメント・PR 操作を controller に提供する。
- Docker platform adapter: runner image の起動、egress proxy、ログ回収、停止を controller に提供する。
- Claude Code executor: workflow が要求するモデル実行を runner に提供する。
- launchd adapter: controller の定期実行を macOS で提供する。

adapter はコアに依存してよいが、コアは adapter の具体実装に依存しない。

## Artifact 契約

controller と runner はタスクごとの artifact ディレクトリに保存する versioned JSON でのみ通信する。契約は JSON Schema と TypeScript 型から生成し、両者で同じ schema を検証する。

### RunRequest

`RunRequest` は次を必須とする。

- `schema_version`
- `run_id`
- task 識別子と表示用メタデータ
- 取得済みの Issue コンテキスト
- workflow ID と version
- 予算・時間・再試行に関する実行制限
- 作業ディレクトリ、ブランチ、artifact ディレクトリ

runner は `RunRequest` 以外の Issue 状態を参照しない。

### RunResult

`RunResult` の status は `succeeded`、`needs_info`、`blocked`、`failed` のいずれかである。結果には次を含める。

- broker が照合・push するブランチ、PR の title / body などの生成物参照
- 構造化された質問または失敗理由
- フェーズごとの検証結果、レビュー処置、コスト、終了時刻
- artifact 完全性を確認する content-addressed manifest の file と SHA-256（schema上は互換性のため省略可能だが production controller は必須とする）

### RunEvent

`RunEvent` は追記専用で、フェーズ開始・完了・再試行・予算超過・外部障害を記録する。イベントは可観測性と将来の判断履歴に使うが、状態遷移の正本にはしない。

## 状態遷移と失敗処理

GitHub ラベル (`aidd:run`、`aidd:running`、`aidd:needs-info`、`aidd:done`、`aidd:blocked`) は外部表示である。内部の正本は controller の `RunRecord` とする。controller だけが GitHub の状態を変更する。

```text
queued → starting → running → collecting → succeeded
                         │         │
                         │         ├→ needs_info
                         │         ├→ blocked
                         │         └→ failed
                         └→ retry_wait → starting
```

- 再試行可能: GitHub、モデル API、runner 起動の一時障害。controller が上限と指数バックオフを管理する。
- 人間待ち: 要件不明、権限不足、意思決定待ち。controller が質問を投稿して `needs-info` に遷移する。
- 恒久失敗: 予算・時間超過、成果物 schema 違反、品質ゲート不合格。WIP と根拠を残して `blocked` にする。
- 安全上の失敗: allowlist 違反、artifact 改ざん、想定外の権限要求。再試行せず `blocked` にする。

controller は runner が停止した場合、`RunResult` とイベント manifest の有無を確認し、正常完了・安全な失敗・再試行対象の外部障害を区別する。

## 実装基盤

- Node.js 22 と TypeScript を controller、contracts、workflow engine、adapter の実装に使う。
- JSON Schema を成果物契約の正本にし、TypeScript 型は schema から生成する。
- Vitest を unit / integration / contract test に使う。
- Bash は launchd 起動など OS 固有の薄いラッパーだけに残す。
- 運用上必要な振る舞いは Vitest の unit / integration / e2e suite で継続検証する。

Node.js 22 は既存 runner image に含まれる。controller 側にも Node.js 22 と package manager を導入する。

## 配布境界

モノレポで package の API とバージョンを安定させた後、以下の3リポジトリへ抽出する。

1. **aidd-autopilot-core**: controller、contracts、状態機械、スケジューリング抽象。
2. **aidd-autopilot-runner**: runner protocol、隔離実行、Claude Code executor、Docker runner image。
3. **aidd-workflow-aidd**: aidd / superpowers を用いる workflow、プロンプト、品質ゲート、レビュー処置台帳。

GitHub adapter と launchd adapter は core の初期 adapter として開始し、Docker platform adapter は runner の初期 platform binding として開始する。後続のクラウド runner や別 Issue provider は同じ契約を満たす新しい adapter として追加する。

## 品質とセキュリティ

- controller は workflow version、runner image digest、adapter version を各 `RunRecord` に固定して記録する。
- runner image は aidd / superpowers のソースを固定コミットで取り込み、ビルド時に任意の marketplace HEAD を取得しない。
- production config は digest-pinned runner image、egress allowlist、非空の絶対
  controller audit directory を必須とする。main への pull request 必須ルールは GitHub の
  active branch rules から実 private fixture smoke 前に確認し、人間によるマージ判断を維持する。
- `RunRequest`、`RunResult`、`RunEvent` の schema 違反は安全上の失敗として扱う。
- model が書き込める対象は作業 workspace だけに限定する。artifact は root coordinator、作業 branch の push は host broker、Issue の状態変更と PR 作成は controller がそれぞれ別 credential/capability で行う。

## テストと移行記録

- contract test: request / result / event の各 schema と後方互換性を検証する。
- controller test: 状態遷移、再試行、予算、時間超過、通知の単体テストを行う。
- adapter test: GitHub と Docker の失敗注入、冪等な再試行、ログ回収を検証する。
- runner test: workflow の成功、質問、品質ゲート不合格、schema 違反を検証する。
- e2e test: 明確な S、曖昧、M/L、外部障害、runner crash の fixture Issue を使う。

移行時には実 Docker entrypoint を使う4 fixture の比較と自動 suite が成功した。一方、private
repository での clear S / ambiguous S smoke は、必要な外部権限・secret・費用を与えずに進める
という明示的な判断により実施していない。この例外、削除権限、保持したローカル証跡、残存リスク、
運用上の推奨事項は `docs/verification/2026-07-31-modular-core-cutover.md` に記録する。出荷後の
production 実行経路は modular controller のみとする。

## 攻撃面の評価

- 外部依存の停止: controller が外部障害を retry_wait に遷移させ、runner を二重実行しない。
- 10倍の実行量: キューと scheduler を controller に閉じ込め、workflow と runner を変更せずに並列実行 policy を置換できる。
- 切り戻し: migration commit を revert し、レビュー済みの pinned image / configuration を再配備する。GitHub の状態と artifact は削除しない。
- 前提崩壊: artifact 契約が不足していた場合、contract test と manifest 検証が runner の結果受理を止める。新しいフィールドは schema version を上げ、未対応 controller は未知の version を実行しない。
