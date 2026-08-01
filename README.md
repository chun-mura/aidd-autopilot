# aidd-autopilot

GitHub Issue にラベルを付けると、隔離コンテナ内のヘッドレス Claude Code が
triage→設計→実装→検証→PR作成まで自動で行う。マージ判断は人間が行う。

設計書: `docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md`

## Modular runner の信頼境界

controller は run ごとの artifact root を owner-only（mode `0700`）ディレクトリとして作成し、
その所有者以外が親ディレクトリを含めて差し替えられない状態で runner に渡す。runner は既存の
`lstat` / `realpath` / device・inode 検証を維持し、artifact の event、manifest、result を扱う
唯一のプロセスとなる。

workflow は runner の子プロセスとして起動される。標準入力には検証済み `RunRequest` から
`workspace.artifact_dir` を除いた JSON だけを受け取り、標準出力には次の version 1 JSON Lines
だけを返す。

```json
{"protocol_version":1,"kind":"event","payload":{"schema_version":1,"run_id":"run-1","type":"phase_started","occurred_at":"2026-08-01T00:00:00.000Z"}}
{"protocol_version":1,"kind":"result","payload":{"schema_version":1,"run_id":"run-1","status":"succeeded","finished_at":"2026-08-01T00:01:00.000Z","artifacts":{}}}
```

子プロセスには artifact パス、event writer、manifest/result の finalize capability を渡さない。
runner は workflow 用の cwd、環境変数、起動引数から artifact root の参照も除去する。
runner 親が各行と payload の schema / `run_id` を検証し、event を追記し、子の正常終了後に
result を一度だけ確定する。非 JSON、不正 message、result 欠落・重複、result 後の出力、非 0
終了は、親が schema-valid な `blocked` result に安全に収束させる。
`limits.max_wall_clock_seconds` を超えた子も強制停止し、同じ失敗経路で確定する。

finalize 時は manifest を `manifest.<sha256>.json` として no-clobber 公開し、その file と SHA-256
を `result.json` の `manifest` に記録する。`result.json` だけが commit marker であり、競合でその
公開が `EEXIST` になった場合は既存の manifest/result 組を変更しない。result が参照しない
content-addressed manifest は確定済み run の一部として扱わない。

## 前提

- macOS + Docker (または OrbStack)
- `gh` `jq` `bats` `python3` (`brew install gh jq bats-core`; python3 は scripts/install-launchd.sh が使用)
- Anthropic 認証: `claude setup-token` で発行した OAuth トークン、または API キー
- GitHub: fine-grained PAT (対象リポジトリの contents / pull requests / issues の Read+Write のみ)
- 対象リポジトリの main にブランチ保護 (直 push 禁止) を設定しておくこと
- 本ツールはプライベートリポジトリ、または issue コメント投稿者を全員信頼できるリポジトリでのみ使用すること
  (issue・コメント本文は自動承認されたエージェントセッションにそのまま渡され、
  needs-info 状態のタスクはリポジトリメンバー (OWNER/MEMBER/COLLABORATOR) のコメントで再開できるため)

## セットアップ

1. 設定ファイルを作る:

   ```bash
   mkdir -p ~/.aidd-autopilot
   cat > ~/.aidd-autopilot/config.json <<'EOF'
   {
     "repos": ["<owner>/<repo>"],
     "github_token": "<fine-grained PAT>",
     "anthropic_auth_mode": "oauth",
     "anthropic_token": "<claude setup-token の出力>"
   }
   EOF
   chmod 600 ~/.aidd-autopilot/config.json
   ```

2. イメージをビルド: `scripts/build-image.sh`
3. 対象リポジトリにラベルを作成: `bin/aidd-autopilot init-repo <owner>/<repo>`
4. Watcher を常駐させる: `scripts/install-launchd.sh`

## 使い方

- Issue に `aidd:run` ラベルを付けると自動で着手される
- 規模を指定したい場合は `aidd:size-S/M/L` ラベルを併用 (無指定なら自動判定；S の場合は設計フェーズを省略)
- エージェントが質問した場合 (`aidd:needs-info`) はリポジトリメンバーがコメントで回答すると自動再開
- 詰まった場合 (`aidd:blocked`) は報告コメントとログ (`~/.aidd-autopilot/logs/`) を確認し、
  対処後に `aidd:run` を付け直す
- Claude のレート上限だけはセッション内で自動再試行する (1回・既定60秒待機)。
  認証エラーやその他の失敗は再試行せず `aidd:blocked` になる
- 安全確認だけしたい場合: `bin/aidd-autopilot run <repo> <issue> --dry-run`
- 状況確認: `bin/aidd-autopilot status` (過去の実行履歴の集計も表示。
  1タスク=1行の記録は `~/.aidd-autopilot/history.jsonl`)

## 設定項目 (config.json)

| キー | デフォルト | 説明 |
|------|-----------|------|
| repos | (必須) | 監視対象リポジトリの配列 |
| github_token | (必須) | fine-grained PAT |
| anthropic_auth_mode | (必須) | `oauth` または `api_key` |
| anthropic_token | (必須) | OAuth トークンまたは API キー |
| container_runtime | docker | コンテナランタイムコマンド |
| image | aidd-autopilot-runner:latest | Runner イメージ |
| max_wall_clock_minutes | 120 | タスクの実行時間上限 |
| max_usd_per_task | 10 | タスクあたりのトークン予算 (USD) |
| container_memory | 4g | コンテナのメモリ上限 (docker `--memory`) |
| container_pids_limit | 512 | コンテナのプロセス数上限 (docker `--pids-limit`) |
| egress | allowlist | `allowlist`: 許可ドメイン以外への外部通信を遮断 / `open`: 制限なし |
| egress_allowlist | [] | 許可ドメインの追加分 (サブドメインも許可される)。社内APIや追加レジストリ用 |
| proxy_image | aidd-autopilot-proxy:latest | Egress プロキシのイメージ |

## Egress 制限

デフォルト (`egress: "allowlist"`) では、runner コンテナは外部への経路を持たない
internal ネットワークに置かれ、squid サイドカー経由でのみ通信できる。
許可されるのは Anthropic API・GitHub・主要パッケージレジストリ
(npm / PyPI / crates.io / Go / Maven / RubyGems) のみで、それ以外は
プロンプトインジェクション等による持ち出し対策として遮断される
(拒否ログはプロキシコンテナ `aidd-autopilot-proxy` の docker logs で確認可能)。

対象リポジトリが他のドメインへ通信する場合 (社内API、その他のレジストリ等) は
`egress_allowlist` に追加するか、`egress: "open"` で制限を無効化する。
