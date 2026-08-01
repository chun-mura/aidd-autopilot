# aidd-autopilot

GitHub Issue にラベルを付けると、TypeScript controller が状態と外部通知を一元管理し、
隔離コンテナ内の workflow が triage→設計→実装→検証を実行する。PR 作成と Issue 更新は
controller だけが行い、マージ判断は人間が行う。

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
     "repositories": ["<owner>/<repo>"],
     "controller_github_token": "<Issues/PR write, Contents read PAT>",
     "runner_github_token": "<working-branch Contents write PAT>",
     "runner_model_token": "<Claude OAuth token or API key>",
     "runner_model_auth_mode": "oauth",
     "runner_image": "sha256:<64 hex Docker image ID>",
     "repository_workspaces": {"<owner>/<repo>": "/absolute/path/to/target"},
     "data_directory": "/absolute/path/to/.aidd-autopilot",
     "egress": "allowlist",
     "egress_allowlist": []
   }
   EOF
   chmod 600 ~/.aidd-autopilot/config.json
   ```

2. modular/legacy イメージをビルドし、両設定を更新:

   ```bash
   AP_CONTROLLER_CONFIG="$HOME/.aidd-autopilot/config.json" \
   AP_LEGACY_CONFIG="$HOME/.aidd-autopilot/legacy-config.json" \
   scripts/build-image.sh
   ```

3. controller をビルド: `npm run build --workspace @aidd-autopilot/controller`
4. 4 fixture を両イメージで実行し cutover approval を作成:
   `bin/aidd-autopilot controller verify-cutover`
5. Watcher を常駐させる: `scripts/install-launchd.sh`

## 使い方

- Issue に `aidd:run` ラベルを付けると自動で着手される
- 規模を指定したい場合は `aidd:size-S/M/L` ラベルを併用 (無指定なら自動判定；S の場合は設計フェーズを省略)
- エージェントが質問した場合 (`aidd:needs-info`) はリポジトリメンバーがコメントで回答すると自動再開
- 詰まった場合 (`aidd:blocked`) は報告コメントとログ (`~/.aidd-autopilot/logs/`) を確認し、
  対処後に `aidd:run` を付け直す
- Claude のレート上限だけはセッション内で自動再試行する (1回・既定60秒待機)。
  認証エラーやその他の失敗は再試行せず `aidd:blocked` になる
- 1回実行: `bin/aidd-autopilot controller tick`
- 状況確認: `bin/aidd-autopilot controller status`
- 外部更新を抑止する shadow 実行: `bin/aidd-autopilot controller dry-run`
- 4 fixture の legacy dry-run / modular Docker shadow 検証:
  `bin/aidd-autopilot controller verify-cutover`
- 新旧 artifact 比較: `bin/aidd-autopilot controller compare <legacy.json> <controller.json>`

shadow 実行は request、event、予測 result を owner-only artifact directory に残すが、ラベル変更、
branch push、PR 作成は行わない。比較は terminal status、PR body、total cost の全項目が一致した場合だけ
成功する。不一致時の終了コードは `3` である。production `controller tick` は、全4 fixture が
各 fixture の期待結果と一致し、かつ現在の modular/legacy 両 image、fixture、比較契約に結び付いた
owner-only `cutover-approved.json` が存在しない限り新規 dispatch しない。承認失効中でも既存 run の回収と cleanup は継続する。
イメージ再ビルド後は `verify-cutover` を再実行する。

切り戻し時は旧形式の設定を `~/.aidd-autopilot/legacy-config.json` に保持し、旧実装を
`bin/aidd-autopilot legacy poll` で起動できる。別の場所を使う場合は
`AIDD_AUTOPILOT_LEGACY_CONFIG` で指定する。旧コードと Bats テストは `legacy/` に保持し、
移行検証完了までは削除しない。legacy 設定の `image` は必須で、専用 `aidd-autopilot-legacy` image の
raw `sha256:<64 hex>` ID または registry digest のみを許容する。legacy launcher は起動前に entrypoint を検査し、modular runner image を拒否する。

## 設定項目 (config.json)

| キー | デフォルト | 説明 |
|------|-----------|------|
| repositories | (必須) | 監視対象リポジトリの配列 |
| controller_github_token | (必須) | controller 専用の Issue / PR credential |
| runner_github_token | (必須) | runner 専用の作業 branch credential |
| runner_model_token | (必須) | runner 専用のモデル credential |
| runner_model_auth_mode | (必須) | `oauth` または `api_key` |
| container_runtime | docker | コンテナランタイムコマンド |
| runner_image | (必須) | `sha256:<64 hex>` のローカル immutable image ID、または `name@sha256:<64 hex>` のregistry digest |
| repository_workspaces | (必須) | 各 repository と基準 checkout 絶対パスの対応。origin を照合し、run ごとに独立 checkout を作る |
| data_directory | (必須) | controller state / artifact の絶対パス |
| max_wall_clock_seconds | 7200 | タスクの実行時間上限 |
| max_usd_per_task | 10 | タスクあたりのトークン予算 (USD) |
| max_attempts | 2 | runner の総試行回数。既定値は初回 + rate-limit 再試行1回 |
| container_memory | 4g | コンテナのメモリ上限 (docker `--memory`) |
| container_pids_limit | 512 | コンテナのプロセス数上限 (docker `--pids-limit`) |
| egress | allowlist | `allowlist`: 許可ドメイン以外への外部通信を遮断 / `open`: 制限なし |
| egress_allowlist | [] | 許可ドメインの追加分 (サブドメインも許可される)。社内APIや追加レジストリ用 |
| allow_open_egress | false | `egress: open` を明示承認する安全確認。`true` が必須 |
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
