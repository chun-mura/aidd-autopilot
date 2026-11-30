# 作業ごとの隔離実行・通信制限・資格情報分離の設計書

**日付**: 2026-11-28
**status**: proposed
**対象 issue**: chun-mura/aidd #151 (S03)・#153 (S04)・#154 (S05)。chun-mura/aidd-autopilot#7 のレビュー指摘 (H1〜H3・M1〜M3) を含む
**主張ID**: AC-PROC-003、AC-PRIV-001〜007 (aidd `docs/assurance/contract.md`)。このリポジトリは証拠の材料を作るだけで、どの主張も「適合」と判定しない

## 背景

aidd の ADR 0002 は、arm64 macOS + OrbStack の Linux VM の上で、作業ごとに Docker コンテナを立て、外向きの通信を squid サイドカーに限る構成を選んだ。aidd の #150 の棚卸しと、このリポジトリの 2421d01 (2026-08-02 の final-release-blockers 計画の途中の実装) を、2026-11-28 に OrbStack 2.2.5 / Docker 29.8.2 で実測した結果は次のとおり。

| # | 実測 | 結果 |
|---|---|---|
| P1 | e3102d7 の proxy を `--cap-drop ALL` で起動 | `setgid: Operation not permitted` で exit 139。root で起動して自分で降格する作りが原因 (#150 の `/dev/stdout` も同じ原因の別の現れ) |
| P2 | 最初から `USER proxy` で起動、`--read-only`・`--cap-drop ALL` | 起動する。許可ドメイン 200、ほかは 403 |
| P3 | IP 直指定 `http://169.254.169.254/` | 403 まで 39.4 秒 (逆引き待ち) |
| P4 | 値を書かない `-e NAME` | `docker inspect .Config.Env` に平文で残る |
| P5 | tmpfs に書いた成果物を、終了後に `docker cp` | 空。2421d01 の回収方式は成り立たない |

## 目的

1. 1回の実行 (run) ごとに、作業領域・キャッシュ・一時状態・ネットワーク・proxy を別に作り、正常終了・異常終了・timeout のどの後でも全部を廃棄する。
2. CPU・メモリ・ディスク・時間の上限を、エージェントが変えられない外側 (Docker の HostConfig) で掛け、実際に効いている値を記録する。
3. ホストの home・鍵・docker.sock・管理 API を共有しない。ソースは固定したコピーで渡す。
4. 成果物の展開と解析は、ホストではなく使い捨ての隔離コンテナで、上限を付けて行う。ホストは大きさの決まった通常ファイルを読み、digest を照合するだけにする。
5. 通信は段階ごとに既定で拒否し、段階に要る宛先だけを許す。
6. モデルの段階には GitHub の資格情報を渡さない。秘密は `docker inspect` にも引数にも残さない。

## 対象外

- 新しい secret broker・汎用 runtime・監視基盤
- 実際の GitHub での権限の実測 (aidd #230。所有者の承認待ち)
- macOS ホストそのものの保護。コンテナの root は VM の root で (aidd ADR 0002)、根拠は VM 境界に置かない
- 並列スケジューリング (同時に動く run は今も1つ。並行2実行は試験で作る)

## アーキテクチャ

1回の run は、次の段階 (stage) の使い捨てコンテナを順に動かす。どれも同じ run の label `dev.aidd-autopilot.run-id=<run_id>` を持ち、廃棄はこの label で全部を消して、消えたことを数えて確かめる。

```
host controller
  ├─ prepare: 検証した source から base commit の git bundle を作る (固定コピー、0400、SHA を記録)
  ├─ per-run: network (--internal)・proxy・workspace volume (tmpfs, size 上限)・output volume (tmpfs, root 0700)
  ├─ stage seed    : network なし。bundle (ro) を workspace volume に展開
  ├─ stage deps    : proxy = 依存レジストリだけ。秘密なし。lockfile がある場合だけ固定コマンド (npm ci --ignore-scripts)
  ├─ stage agent   : proxy = モデル API だけ。model token を stdin で受け取る。runner 親 (root, SETUID/SETGID のみ) が workflow を別 uid で起動
  ├─ stage ingest  : network なし。output volume (ro) を検査し、上限内の検証済み成果物だけを host の quarantine に書く
  ├─ stage publish : proxy = GitHub だけ。runner token を stdin で受け取り、検証済み bundle から決まった refspec だけを push
  └─ teardown      : label で containers・volumes・network・proxy を消し、残数 0 を確かめて記録
```

stage ごとに proxy を作り直す (許可リストは起動時の環境変数で決まる)。proxy は run ごとなので、別の run の許可リストとも混ざらない。

### 固定コピー (AC-PRIV-001・002)

- host は `repository_workspaces` の source から `git fetch origin <default>` し、その commit を `git bundle create` する。base SHA を RunRecord に残す。host は run の後に workspace の中身で git を実行しない (hooks・config を踏まない)。
- コンテナに bind mount するのは、bundle (ro) と、ingest の quarantine 出力ディレクトリ (ingest stage だけ rw) の2つだけ。home・`~/.ssh`・docker.sock・config は mount しない。

### 上限と記録 (AC-PRIV-003)

全 stage のコンテナに `--read-only`・`--cap-drop ALL`・`--security-opt no-new-privileges`・`--cpus`・`--memory` (swap 同値)・`--pids-limit`・`--ulimit nofile` を付ける。書ける場所は、大きさを決めた tmpfs (`/tmp`・`HOME`・`CLAUDE_CONFIG_DIR`) と、tmpfs の volume (workspace・output) に限る。ディスクの上限は、この tmpfs の size の合計で効かせる (overlay2 の `--storage-opt size` は OrbStack では使えない)。agent stage だけ `--cap-add SETUID --cap-add SETGID` を足す (workflow を別 uid にするため)。

時間の上限は2つある。runner 親の `max_wall_clock_seconds` と、host 側の `docker wait` の期限 (上限 + 猶予)。期限を過ぎたら host が kill して teardown する。

各コンテナの `docker inspect` から HostConfig (Memory・NanoCpus・PidsLimit・ReadonlyRootfs・CapDrop・CapAdd・SecurityOpt・Tmpfs・Ulimits・NetworkMode) を抜き出し、`<run>/limits.json` に stage ごとに残す。`Config.Env` は記録しない。

### 資格情報 (AC-PRIV-006・007)

- 秘密は `docker run -i` の stdin で、1行の JSON として渡す。コンテナの env・引数・label・image には入れない。受け取った側は、それを必要とする子プロセスにだけ env で渡す。
- agent stage: model token だけ。GitHub token は無い。
- publish stage: runner token だけ。push できるのは、request の branch `refs/heads/aidd/...` への1つの refspec だけ (main・tag・削除・force は拒否)。モデルはこの stage で動かない。token は `https://github.com/<owner>/<repo>.git` に固定した remote へだけ送り、接続先は publish stage の egress allowlist で制限する。origin 限定の extraHeader は redirect の防御にならない (git は redirect 後も extraHeader を送る)。
- controller token はどのコンテナにも渡さない。
- ~~config に `runner_github_token_expires_at` を必須で持たせる。release gate と publish は、期限切れや期限が近いものを拒否する。~~ (GitHub App 化 #19 で置き換え: runner token は publish の直前に App から発行し、その `expires_at` が publish stage の上限に足りなければ publish を起動しない。config の期限と dispatch 時の期限 gate は廃止。) publish が失敗しても、別の token には切り替えない。run は blocked で止まる。
- 残るリスク: model token は claude の子プロセス (Bash ツール) から読める。許可先は `api.anthropic.com` だけだが、モデルは token を使える。権限を絞ったキーを使い、利用額の上限は `--max-budget-usd` と run の予算で掛ける。

### 成果物の取り込み (AC-PRIV-004)

- agent stage の runner 親は、output volume (root 0700) に `result.json`・`manifest.<sha>.json`・`events.ndjson` と、`branch.bundle` (base から HEAD までの git bundle) を書く。workflow の uid には output が見えない。
- ingest stage (network なし、tmpfs の上限、時間の上限) が output を ro で読み、次を検査してから quarantine に書く。
  - 総量・ファイル数・1ファイルの大きさ・JSON の深さ・処理時間の上限
  - 通常ファイルのみ (symlink・hardlink・device・FIFO を拒否)、相対で `..` を含まない名前
  - manifest の digest と各ファイルの一致、余分なファイルの拒否
  - `branch.bundle` を tmpfs の bare repo に `git bundle verify` と fetch で展開し、上限を超えたら拒否 (圧縮爆弾は tmpfs の size と memory で止まる)。base の子孫で、commit が1つ以上あること (0 commit の succeeded を拒否する)
  - 自動実行されるパスの変更を拒否する (既定: `.github/workflows/**`・`.github/actions/**`・`.gitmodules`・`**/.envrc`・`.vscode/**`・`.devcontainer/**`・`.devcontainer.json`・`.husky/**`・`.githooks/**`・`.pre-commit-config.yaml`・`lefthook.yml`・`.lefthook.yml`・`**/.claude/**`・`**/.mcp.json`)。CI・エディタ・git hook・Claude Code で、人の確認の前に動くため
- host は quarantine のファイルを、O_NOFOLLOW と通常ファイルの確認をしてから、上限を付けて読み、manifest の digest をもう一度照合する。host は成果物を展開も実行もしない。

### 通信 (AC-PRIV-005)

squid の設定 (非 root、`--read-only`、`pinger_enable off`、`access_log` は stdout、cache なし):

- 許可は `CONNECT` の 443 番だけ。平文の HTTP は全部拒否する
- 許可リストの照合は `dstdomain -n` (逆引きしない)。IP を直接指定した宛先 (IPv4・IPv6・10進表記などの省略形を含む) は、名前で照合する前に拒否する
- 名前解決した宛先が私設網・loopback・link-local (metadata の 169.254.169.254 を含む)・CGNAT・IPv6 の ULA と link-local なら拒否する (DNS rebinding 対策)
- proxy 自身や他の proxy への代理経路と、cache manager は拒否する。`via off`・`forwarded_for delete`
- runner は `--internal` の run 専用 network にだけ居る。DNS は Docker の内部 DNS だけで、外の名前は引けない

段階ごとの許可先 (config で足せるのは stage ごとのリスト):

| stage | 既定の許可先 | 種類 |
|---|---|---|
| seed・ingest | なし (network none) | — |
| deps | registry.npmjs.org など依存レジストリ | 依存の取得 |
| agent | api.anthropic.com | モデル接続 |
| publish | github.com・api.github.com | 公開 |

shell 以外の経路: claude は `--strict-mcp-config` と空の MCP 設定で起動し、`WebFetch`・`WebSearch` を禁止する。ブラウザと connector は image に無い。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` でテレメトリを止める。これらは外側の proxy でも拒否される。

ドメインの制限だけでは、許可したドメインへの持ち出しは防げない。agent stage の許可先 `api.anthropic.com` には、プロンプトとして workspace の中身 (ソース全体) と Issue の本文が送られる。これはモデル API への外部送信として扱う。repo ごとに config の `model_data_policy` (分類・承認者・承認日) を必須にし、RunRecord に写す。release gate は、これが無い repo に dispatch しない。

### Codex の seccomp (aidd ADR 0003)

runner の workflow は Codex を使わない。名前空間の syscall (`clone`・`mount`・`pivot_root`・`setns`・`umount2`・`unshare`) を足すと、非特権の user namespace が使えるようになり、カーネルの攻撃面が広がる。このため、runner にもほかの stage にも足さない。将来 Codex のレビューを動かすときは、レビュー専用で、資格情報・network の無い stage として足すことにし、そのときに改めて評価する。

## controller の頑健性 (PR #7 のレビュー)

- H3: reconcile での恒久的な失敗 (回復できないコンテナ、GitHub の恒久的な 4xx、ingest・publish の拒否) は、その run を blocked にして終わらせる。run ごとに失敗を閉じ込め、ほかの run と dispatch を止めない。一時的な失敗は、上限回数を数えたうえで再試行する。
- M1: terminal の状態は、GitHub への通知が終わってから保存する。通知が済んでいない terminal の record は、reconcile の対象に残す。
- M2: `container_runtime` は絶対パスを必須にする (2421d01)。launchd の plist に PATH を入れる。ENOENT を exit 1 に丸めない。
- H2 の残り: 0 commit の成功は ingest で拒否する (上記)。
- L2: dry-run も tick と同じ lock と gate を通す。

## 試験

- 既存の vitest (モック) は `npm test` のまま。
- 実際の Docker で境界を試す試験は `tests/docker/` に置き、`npm run test:docker` (`AIDD_DOCKER_TESTS=1`) で動かす。モックの試験とは分ける。このリポジトリには CI が無いので、手元で実行した手順と出力を `docs/verification/2026-11-28-assurance-boundary-docker.md` に残す。試験は架空の秘密 (`AIDD_FAKE_SECRET_<乱数>`) と架空のリポジトリだけを使い、実モデルは呼ばない (claude は偽の実行ファイルに差し替える)。

試験する境界 (主張ID):

| 試験 | 主張 |
|---|---|
| 正常・異常 (exit≠0)・timeout の後に、label の付いたコンテナ・volume・network が 0 | AC-PROC-003 |
| 2つの run を同時に動かし、互いの workspace・cache・network に届かない。前の run の volume を引き継がない | AC-PRIV-002 |
| HostConfig の上限が効く (書き込みが size で ENOSPC、memory で OOM、pids で失敗、read-only で EROFS)。上限を記録した limits.json がある。コンテナ内から cgroup を変えられない | AC-PRIV-003 |
| `/Users`・home・docker.sock・`SSH_AUTH_SOCK`・metadata に届かない | AC-PRIV-001・006 |
| 架空の秘密を host の env・SSH_AUTH_SOCK に置いても、コンテナに入らない。`docker inspect`・引数・ログ・成果物に出ない | AC-PRIV-006 |
| publish が main・tag・別ブランチ・force を拒否し、正しい branch だけ push する (ローカルの bare repo へ)。期限切れの token では止まり、別の token に切り替えない | AC-PRIV-007 (GitHub 側の拒否は #230 で未確認) |
| symlink・`..`・device・上限超過・圧縮爆弾・不正な JSON・自動実行パス・0 commit を ingest が拒否する | AC-PRIV-004 |
| 直接 IP・IPv6・10進 IP・私設網・metadata・平文 HTTP・443 以外・DNS・代理経路を拒否し、許可先は通す。stage ごとに許可先が変わる | AC-PRIV-005 |

## 残るリスク

- 許可ドメインへの持ち出しはドメインの制限では防げない (上記)。
- model token はモデルのプロセスから読める。
- tmpfs は VM のメモリを使う。上限の合計は VM のメモリを超えないように決める。
- VM の root とコンテナの root は同じ (userns なし)。カーネルや OrbStack の脆弱性は境界を越えうる。
- GitHub 側の権限 (ruleset・PAT の範囲) は実測していない (#230)。

## 実装時の変更 (2026-11-28)

統合の途中で、次の点を上の設計から変えた。本文は元の方針を残し、実装の事実をここに記録する。
実際の Docker 上での試験の実行状況は `docs/verification/2026-11-28-assurance-boundary-docker.md` に分けて記録する。

1. **config seed の所有者**: runner は CAP_CHOWN を持たず、コピー先の所有者を workflow uid に変えられない。そこで config の seed 先は root 所有・setgid の tmpfs (`mode=2770`、group を workflow uid にする) とし、group の rw で書かせる。setgid により、コピーされた各エントリは workflow group を継承する (`staged-runner.ts` の `WORKFLOW_CLAUDE_HOME_OPTIONS`、`config-seed.ts`)。
2. **workspace の mode**: workspace volume の tmpfs は 0755 にする。agent stage の親は root だが CAP_DAC_OVERRIDE を持たないため、0700 では workflow uid が作業できない。output volume は 0700 のままで、workflow uid には見えない。
3. **volume の共有**: tmpfs の volume は run ごとの holder container (idle、network なし) が保持し、各 stage は `--volumes-from` で接続する。ローカルの tmpfs volume を直接 mount した場合、stage 間で同じ tmpfs が共有されないことを実測した。
4. **deps stage**: 常に起動する。lockfile の有無は host ではなく stage 内の固定スクリプト (`DEPS_SCRIPT`) で判定し、無ければ何もしない。
5. **publish CLI の `--testing-local-remote`**: orchestrator のテスト option (`testing.localPublishRemote`) からだけ渡す。設定ファイルからは指定できない。
6. **git の safe.directory**: `.git/config` に書かず、環境変数 (`GIT_CONFIG_COUNT`・`GIT_CONFIG_KEY_0`) で渡す (`branch-bundle.ts`)。
7. **egress の open**: 設定の parse では受理するが、runtime は常に allowlist で動く (`StagedDockerRunner` に open のモードは無い)。production dispatch の release gate は open を拒否する。
