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
- `gh` `jq` `python3` (`brew install gh jq`; python3 は scripts/install-launchd.sh が使用)
- Anthropic 認証: `claude setup-token` で発行した OAuth トークン、または API キー
- GitHub: controller 専用の fine-grained PAT (Issues / Pull requests の Read+Write、Contents の Read、
  Administration の Read+Write) と、runner 専用の別 PAT (Contents の Read+Write)。runner PAT を
  controller に使ったり、controller PAT を runner に渡したりしない。controller が repository-level
  ruleset の `bypass_actors` を取得するには、PAT の発行ユーザーにも repository admin または
  `edit repository rules` カスタムロールが必要。org / enterprise から継承した ruleset の
  `bypass_actors` を取得するには、その親 ruleset への write access も必要になる。repository admin と
  `edit repository rules` は repository-level ruleset だけを対象とし、親 ruleset の権限を付与しない。
  Metadata Read だけではこのフィールドを確認できない
- 対象リポジトリの main に pull request を必須とするブランチ保護 (直 push 禁止) を設定しておくこと
  (ruleset の bypass actor は空、classic protection は管理者にも適用し、PR bypass allowance は空にする)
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
     "controller_github_token": "<Issues/PR write, Contents read, Administration write PAT>",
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

2. runner / proxy イメージをビルドし、controller 設定を更新:

   ```bash
   AP_CONTROLLER_CONFIG="$HOME/.aidd-autopilot/config.json" scripts/build-image.sh
   ```

3. controller をビルド: `npm --prefix apps/controller run build`
4. Watcher を常駐させる: `scripts/install-launchd.sh`

## 使い方

- Issue に `aidd:run` ラベルを付けると自動で着手される
- 規模を指定したい場合は `aidd:size-S/M/L` ラベルを併用 (無指定なら自動判定；S の場合は設計フェーズを省略)
- エージェントが質問した場合 (`aidd:needs-info`) はリポジトリメンバーがコメントで回答すると自動再開
- 詰まった場合 (`aidd:blocked`) は報告コメントと `data_directory/production/artifacts/<run-id>/` を確認し、
  対処後に `aidd:run` を付け直す
- Claude のレート上限だけはセッション内で自動再試行する (1回・既定60秒待機)。
  認証エラーやその他の失敗は再試行せず `aidd:blocked` になる
- 1回実行: `bin/aidd-autopilot controller tick`
- 状況確認: `bin/aidd-autopilot controller status`
- 外部更新を抑止する shadow 実行: `bin/aidd-autopilot controller dry-run`

shadow 実行は request、event、予測 result を owner-only artifact directory に残すが、ラベル変更、
branch push、PR 作成は行わない。本番実行経路は `controller tick` のみであり、移行時の比較経路は
削除済みである。移行判断と未実施の private smoke に伴う残存リスクは
`docs/verification/2026-07-31-modular-core-cutover.md` に記録している。

## 設定項目 (config.json)

| キー | デフォルト | 説明 |
|------|-----------|------|
| repositories | (必須) | 監視対象リポジトリの配列 |
| controller_github_token | (必須) | controller 専用の Issue / PR credential。fine-grained PAT には Issues / Pull requests の Read+Write、Contents Read、Administration Read+Write が必要。repository-level ruleset の `bypass_actors` を取得するには、発行ユーザーにも repository admin または `edit repository rules` カスタムロールが必要。継承した org / enterprise ruleset には、その親 ruleset への write access も必要。repository admin と `edit repository rules` が対象とするのは repository-level ruleset だけであり、Metadata Read だけでも不十分 |
| runner_github_token | (必須) | runner 専用の作業 branch credential。Contents Read+Write だけを付与し、controller には使わない |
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
| egress | allowlist | production dispatch の release gate で `allowlist` のみ許可。許可ドメイン以外への外部通信を遮断 |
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
必要なドメインだけを `egress_allowlist` に追加する。`egress: "open"` は明示承認しても production
dispatch gate で拒否される（既存 run の reconciliation と status のため config 読み込み自体は可能）。

production の `controller tick` は、新規 dispatch と `retry_wait` 再試行の直前に、PR の target
branch である `main` を GitHub から照会する。適用中の active ruleset に `pull_request` rule があるか、
classic branch protection の `required_pull_request_reviews` が有効な場合だけ処理を続ける。ruleset
の bypass actor が空でない場合、または classic protection が管理者に適用されない・PR bypass
allowance が空でない場合は拒否する。target branch や rule が無い場合、または API を
権限不足・通信障害などで確認できない場合は fail closed で dispatch を止める。既存 run の
reconciliation と terminal runner cleanup は、この gate より前に引き続き実行する。
