# aidd-autopilot Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** GitHub Issue にラベルを付けると、使い捨てコンテナ内のヘッドレス Claude Code が triage→設計→実装→検証→PR作成まで自動で行うシステムを作る。

**Architecture:** ホスト常駐の Watcher (launchd 定期起動の一発ポーリング) が `aidd:run` ラベルの Issue を検知してコンテナを起動する。コンテナ内の Pipeline Driver がフェーズごとに独立した `claude -p` セッションを呼び、成果物はファイルで受け渡す。状態機械は Issue ラベルそのもの。正常系の終端遷移 (done/needs-info/blocked) はコンテナ内 Driver が行い、クラッシュ・タイムアウトは Watcher が回収して blocked にする。

**Tech Stack:** bash + jq (ホスト・コンテナ共通)、bats-core (ユニットテスト)、Docker/OrbStack (コンテナ)、gh CLI (GitHub API)、Claude Code headless (`claude -p --dangerously-skip-permissions`)、launchd (定期実行)。

## Global Constraints

- Spec: `docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md`
- コード内コメント・コミットメッセージは英語。ドキュメントは日本語
- 認証情報をコンテナイメージに焼かない (起動時の環境変数注入のみ)
- GitHub token は fine-grained PAT (対象リポジトリの contents+PR+issues 書込のみ) を前提とし、main 直 push はリポジトリ側ブランチ保護で禁止する
- 状態ラベル: `aidd:run` `aidd:running` `aidd:needs-info` `aidd:blocked` `aidd:done`、規模指定: `aidd:size-S` `aidd:size-M` `aidd:size-L`
- ブランチ名: `aidd/issue-<番号>`
- エージェントの全コメントは HTML マーカー `<!-- aidd-autopilot -->` を含む。質問コメントは追加で `<!-- aidd-autopilot:question -->`
- ホスト設定: `~/.aidd-autopilot/config.json` (chmod 600 必須)。状態: `~/.aidd-autopilot/state/`、ログ: `~/.aidd-autopilot/logs/`
- 同時実行は 1 タスク固定 (Phase 1)
- 上限デフォルト: ウォールクロック 120 分、タスクあたり $10、検証リトライ 3 回、design-review 再レビュー 2 回、needs-info 往復 2 回
- 全 bash 実行ファイルは `set -euo pipefail`。lib はソースされる前提で set しない

## File Structure

```
aidd-autopilot/
├── bin/aidd-autopilot            # CLI: poll / run / status / init-repo
├── lib/
│   ├── config.sh                 # config.json の読込・検証 (ホスト)
│   ├── github.sh                 # gh ラッパー (ホスト・コンテナ共用)
│   ├── state.sh                  # タスク状態ファイル (ホスト)
│   └── container.sh              # コンテナ起動・監視・停止 (ホスト)
├── pipeline/                     # コンテナ内で動くもの
│   ├── driver.sh                 # フェーズ順序制御・終端遷移・クラッシュ処理
│   ├── common.sh                 # claude 呼出ラッパー・コスト集計・終端処理
│   └── prompts/
│       ├── triage.md
│       ├── design.md
│       ├── implement.md
│       ├── verify.md
│       └── review.md
├── image/Dockerfile              # Runner イメージ
├── scripts/
│   ├── build-image.sh
│   └── install-launchd.sh
├── launchd/com.aidd-autopilot.watcher.plist.template
├── tests/                        # bats
└── README.md
```

---

### Task 1: リポジトリ足場とテストハーネス

**Files:**
- Create: `.gitignore`, `tests/test_helper.bash`, `tests/smoke.bats`

**Interfaces:**
- Produces: `tests/test_helper.bash` の `setup_mock_bin` (モックコマンド置き場を PATH 先頭に追加し `MOCK_LOG` を初期化する関数)。以降の全テストタスクが使う

- [ ] **Step 1: bats-core をインストール**

Run: `brew install bats-core && bats --version`
Expected: `Bats 1.x.x`

- [ ] **Step 2: .gitignore とテストヘルパーを作成**

`.gitignore`:

```gitignore
.DS_Store
*.log
```

`tests/test_helper.bash`:

```bash
# Shared helpers for bats suites.
# setup_mock_bin: create a per-test bin dir, prepend to PATH, reset MOCK_LOG.
setup_mock_bin() {
  MOCK_BIN="$BATS_TEST_TMPDIR/bin"
  mkdir -p "$MOCK_BIN"
  export PATH="$MOCK_BIN:$PATH"
  export MOCK_LOG="$BATS_TEST_TMPDIR/mock.log"
  : > "$MOCK_LOG"
}

REPO_ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
```

`tests/smoke.bats`:

```bash
load test_helper

@test "test harness runs" {
  setup_mock_bin
  [ -d "$MOCK_BIN" ]
}
```

- [ ] **Step 3: テスト実行**

Run: `bats tests/`
Expected: `1 test, 0 failures`

- [ ] **Step 4: Commit**

```bash
git add .gitignore tests/
git commit -m "chore: scaffold repo with bats test harness"
```

---

### Task 2: 設定ローダー lib/config.sh

**Files:**
- Create: `lib/config.sh`, `tests/config.bats`

**Interfaces:**
- Produces: `config_load [path]` — 成功時に以下のグローバル変数を設定して 0 を返す。失敗時は stderr にメッセージを出して 1 を返す
  - `AP_HOME` (デフォルト `~/.aidd-autopilot`)、`AP_REPOS` (改行区切り文字列)、`AP_RUNTIME`、`AP_IMAGE`、`AP_MAX_WALL_MIN`、`AP_MAX_USD`、`AP_GH_TOKEN`、`AP_ANTHROPIC_MODE` (`oauth`|`api_key`)、`AP_ANTHROPIC_TOKEN`

- [ ] **Step 1: 失敗するテストを書く**

`tests/config.bats`:

```bash
load test_helper

make_config() {
  cat > "$1" <<'EOF'
{
  "repos": ["owner/repo-a", "owner/repo-b"],
  "github_token": "ghp_test",
  "anthropic_auth_mode": "oauth",
  "anthropic_token": "sk-test"
}
EOF
  chmod 600 "$1"
}

@test "config_load sets globals with defaults" {
  make_config "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$AP_RUNTIME" = "docker" ]
  [ "$AP_IMAGE" = "aidd-autopilot-runner:latest" ]
  [ "$AP_MAX_WALL_MIN" = "120" ]
  [ "$AP_MAX_USD" = "10" ]
  [ "$AP_GH_TOKEN" = "ghp_test" ]
  [ "$(echo "$AP_REPOS" | wc -l | tr -d ' ')" = "2" ]
}

@test "config_load rejects permissive file mode" {
  make_config "$BATS_TEST_TMPDIR/config.json"
  chmod 644 "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  run config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$status" -eq 1 ]
  [[ "$output" == *"600"* ]]
}

@test "config_load rejects missing github_token" {
  echo '{"repos":["o/r"],"anthropic_auth_mode":"oauth","anthropic_token":"x"}' > "$BATS_TEST_TMPDIR/config.json"
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  run config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$status" -eq 1 ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/config.bats`
Expected: FAIL (`lib/config.sh: No such file`)

- [ ] **Step 3: 実装**

`lib/config.sh`:

```bash
# Load and validate ~/.aidd-autopilot/config.json into AP_* globals.

config_load() {
  local path="${1:-$HOME/.aidd-autopilot/config.json}"
  AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"

  if [ ! -f "$path" ]; then
    echo "aidd-autopilot: config not found: $path" >&2
    return 1
  fi
  local mode
  mode=$(stat -f "%Lp" "$path" 2>/dev/null || stat -c "%a" "$path")
  if [ "$mode" != "600" ]; then
    echo "aidd-autopilot: config must be chmod 600 (found $mode): $path" >&2
    return 1
  fi
  if ! jq -e . "$path" > /dev/null 2>&1; then
    echo "aidd-autopilot: config is not valid JSON: $path" >&2
    return 1
  fi

  AP_REPOS=$(jq -r '.repos[]' "$path")
  AP_GH_TOKEN=$(jq -r '.github_token // empty' "$path")
  AP_ANTHROPIC_MODE=$(jq -r '.anthropic_auth_mode // empty' "$path")
  AP_ANTHROPIC_TOKEN=$(jq -r '.anthropic_token // empty' "$path")
  AP_RUNTIME=$(jq -r '.container_runtime // "docker"' "$path")
  AP_IMAGE=$(jq -r '.image // "aidd-autopilot-runner:latest"' "$path")
  AP_MAX_WALL_MIN=$(jq -r '.max_wall_clock_minutes // 120' "$path")
  AP_MAX_USD=$(jq -r '.max_usd_per_task // 10' "$path")

  local field
  for field in AP_REPOS AP_GH_TOKEN AP_ANTHROPIC_MODE AP_ANTHROPIC_TOKEN; do
    if [ -z "${!field}" ]; then
      echo "aidd-autopilot: config missing required field for $field" >&2
      return 1
    fi
  done
  if [ "$AP_ANTHROPIC_MODE" != "oauth" ] && [ "$AP_ANTHROPIC_MODE" != "api_key" ]; then
    echo "aidd-autopilot: anthropic_auth_mode must be oauth or api_key" >&2
    return 1
  fi
  return 0
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/config.bats`
Expected: `3 tests, 0 failures`

- [ ] **Step 5: Commit**

```bash
git add lib/config.sh tests/config.bats
git commit -m "feat: add config loader with permission and schema validation"
```

---

### Task 3: GitHub 操作層 lib/github.sh

**Files:**
- Create: `lib/github.sh`, `tests/github.bats`

**Interfaces:**
- Consumes: 呼出し側が `GH_TOKEN` を export 済みであること (gh が参照する)
- Produces:
  - `gh_issues_with_label <repo> <label>` — open Issue 番号を1行1件で出力
  - `gh_state_label <repo> <num>` — 現在の `aidd:` 状態ラベルを出力 (size ラベルは除く、無ければ空)
  - `gh_size_label <repo> <num>` — `S`/`M`/`L` または空を出力
  - `gh_transition <repo> <num> <to_label>` — 既存の状態ラベルを外し `to_label` を付ける
  - `gh_comment <repo> <num> <body> [question]` — マーカー付きコメント投稿。第4引数 `question` で質問マーカーも付与
  - `gh_last_comment_is_human <repo> <num>` — 最終コメントが人間 (マーカー無し) なら exit 0
  - `gh_question_rounds <repo> <num>` — 質問マーカー付きコメント数を出力
  - `gh_issue_context <repo> <num>` — `{title, body, comments:[{author,body}]}` の JSON を出力

- [ ] **Step 1: 失敗するテストを書く**

`tests/github.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  source "$REPO_ROOT/lib/github.sh"
}

# Install a gh mock whose case body is passed as $1.
install_gh_mock() {
  cat > "$MOCK_BIN/gh" <<EOF
#!/bin/bash
echo "\$*" >> "\$MOCK_LOG"
case "\$*" in
$1
esac
EOF
  chmod +x "$MOCK_BIN/gh"
}

@test "gh_transition removes current state label and adds new one" {
  install_gh_mock '
  "issue view 5 -R o/r --json labels --jq .labels[].name") printf "aidd:running\naidd:size-M\n" ;;
  *) exit 0 ;;'
  gh_transition "o/r" 5 "aidd:blocked"
  grep -q -- "--remove-label aidd:running --add-label aidd:blocked" "$MOCK_LOG"
}

@test "gh_comment appends marker" {
  install_gh_mock '
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
  *) exit 0 ;;'
  gh_comment "o/r" 5 "hello"
  grep -q "<!-- aidd-autopilot -->" "$BATS_TEST_TMPDIR/body.txt"
}

@test "gh_last_comment_is_human detects human reply" {
  install_gh_mock '
  "issue view 5 -R o/r --json comments"*) echo "a human reply" ;;
  *) exit 0 ;;'
  gh_last_comment_is_human "o/r" 5
}

@test "gh_last_comment_is_human rejects agent comment" {
  install_gh_mock '
  "issue view 5 -R o/r --json comments"*) echo "question <!-- aidd-autopilot -->" ;;
  *) exit 0 ;;'
  run gh_last_comment_is_human "o/r" 5
  [ "$status" -eq 1 ]
}

@test "gh_size_label extracts size" {
  install_gh_mock '
  "issue view 7 -R o/r --json labels --jq .labels[].name") printf "aidd:run\naidd:size-L\n" ;;
  *) exit 0 ;;'
  [ "$(gh_size_label "o/r" 7)" = "L" ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/github.bats`
Expected: FAIL (`lib/github.sh: No such file`)

- [ ] **Step 3: 実装**

`lib/github.sh`:

```bash
# gh CLI wrappers. Caller must export GH_TOKEN.
# Every agent-authored comment carries AP_MARKER so we can tell agent
# comments from human replies without a bot account.

AP_MARKER='<!-- aidd-autopilot -->'
AP_Q_MARKER='<!-- aidd-autopilot:question -->'

gh_issues_with_label() {
  gh issue list -R "$1" --label "$2" --state open --json number --jq '.[].number'
}

_gh_labels() {
  gh issue view "$2" -R "$1" --json labels --jq '.labels[].name'
}

gh_state_label() {
  _gh_labels "$1" "$2" | grep '^aidd:' | grep -v '^aidd:size-' | head -1 || true
}

gh_size_label() {
  _gh_labels "$1" "$2" | sed -n 's/^aidd:size-//p' | head -1 || true
}

gh_transition() {
  local repo="$1" num="$2" to="$3" current args=()
  current=$(gh_state_label "$repo" "$num")
  [ -n "$current" ] && [ "$current" != "$to" ] && args+=(--remove-label "$current")
  args+=(--add-label "$to")
  gh issue edit "$num" -R "$repo" "${args[@]}"
}

gh_comment() {
  local repo="$1" num="$2" body="$3" kind="${4:-}"
  local suffix="$AP_MARKER"
  [ "$kind" = "question" ] && suffix="$AP_MARKER $AP_Q_MARKER"
  printf '%s\n\n%s\n' "$body" "$suffix" \
    | gh issue comment "$num" -R "$repo" --body-file -
}

_gh_last_comment_body() {
  gh issue view "$2" -R "$1" --json comments \
    --jq 'if (.comments | length) == 0 then "" else .comments[-1].body end'
}

gh_last_comment_is_human() {
  local body
  body=$(_gh_last_comment_body "$1" "$2")
  [ -n "$body" ] && [[ "$body" != *"$AP_MARKER"* ]]
}

gh_question_rounds() {
  gh issue view "$2" -R "$1" --json comments \
    --jq "[.comments[] | select(.body | contains(\"aidd-autopilot:question\"))] | length"
}

gh_issue_context() {
  gh issue view "$2" -R "$1" --json title,body,comments \
    --jq '{title, body, comments: [.comments[] | {author: .author.login, body}]}'
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/github.bats`
Expected: `5 tests, 0 failures`

- [ ] **Step 5: Commit**

```bash
git add lib/github.sh tests/github.bats
git commit -m "feat: add gh wrapper layer with label state machine and comment markers"
```

---

### Task 4: 状態ファイルとコンテナ層 lib/state.sh + lib/container.sh

**Files:**
- Create: `lib/state.sh`, `lib/container.sh`, `tests/state.bats`, `tests/container.bats`

**Interfaces:**
- Consumes: `config_load` が設定した `AP_HOME` `AP_RUNTIME` `AP_IMAGE` `AP_MAX_WALL_MIN` `AP_MAX_USD` `AP_GH_TOKEN` `AP_ANTHROPIC_MODE` `AP_ANTHROPIC_TOKEN`
- Produces:
  - `state_path <repo> <num>` — 状態ファイルパスを出力 (`$AP_HOME/state/<owner>__<repo>__<num>.json`)
  - `state_write <repo> <num> <container_id> <log_dir>` — started_at (epoch秒) 込みで書く
  - `state_get <file> <key>` — フィールド値を出力
  - `state_deadline_exceeded <file>` — `AP_MAX_WALL_MIN` 超過なら exit 0
  - `state_all` — 状態ファイルのパスを1行1件で出力
  - `container_start <repo> <num> <log_dir>` — コンテナ起動、container id を出力
  - `container_running <id>` — 実行中なら exit 0
  - `container_kill <id>`

- [ ] **Step 1: 失敗するテストを書く**

`tests/state.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export AP_HOME="$BATS_TEST_TMPDIR/aphome"
  export AP_MAX_WALL_MIN=120
  source "$REPO_ROOT/lib/state.sh"
}

@test "state_write and state_get roundtrip" {
  state_write "o/r" 5 "cid123" "/tmp/logs/5"
  f=$(state_path "o/r" 5)
  [ "$(state_get "$f" container_id)" = "cid123" ]
  [ "$(state_get "$f" repo)" = "o/r" ]
  [ "$(state_get "$f" issue)" = "5" ]
}

@test "state_deadline_exceeded false for fresh task" {
  state_write "o/r" 5 "cid" "/tmp/l"
  run state_deadline_exceeded "$(state_path "o/r" 5)"
  [ "$status" -eq 1 ]
}

@test "state_deadline_exceeded true for old task" {
  state_write "o/r" 5 "cid" "/tmp/l"
  f=$(state_path "o/r" 5)
  jq '.started_at = 1000' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  state_deadline_exceeded "$f"
}

@test "state_all lists state files" {
  state_write "o/r" 5 "c" "/l"
  state_write "o/r" 6 "c" "/l"
  [ "$(state_all | wc -l | tr -d ' ')" = "2" ]
}
```

`tests/container.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export AP_RUNTIME=docker AP_IMAGE="img:latest" AP_MAX_USD=10
  export AP_GH_TOKEN=ghp_x AP_ANTHROPIC_MODE=oauth AP_ANTHROPIC_TOKEN=sk_x
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$1" in
  run) echo "cid-abc" ;;
  inspect) echo "true" ;;
esac
EOF
  chmod +x "$MOCK_BIN/docker"
  source "$REPO_ROOT/lib/container.sh"
}

@test "container_start passes env and mounts, prints cid" {
  cid=$(container_start "o/r" 5 "/tmp/logs/5")
  [ "$cid" = "cid-abc" ]
  grep -q -- "-e CLAUDE_CODE_OAUTH_TOKEN=sk_x" "$MOCK_LOG"
  grep -q -- "-v /tmp/logs/5:/work/artifacts" "$MOCK_LOG"
  grep -q -- "-e AP_REPO=o/r" "$MOCK_LOG"
}

@test "container_start uses api key env in api_key mode" {
  export AP_ANTHROPIC_MODE=api_key
  container_start "o/r" 5 "/tmp/l" > /dev/null
  grep -q -- "-e ANTHROPIC_API_KEY=sk_x" "$MOCK_LOG"
}

@test "container_running reflects docker inspect" {
  container_running "cid-abc"
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/state.bats tests/container.bats`
Expected: FAIL (ファイルが無い)

- [ ] **Step 3: 実装**

`lib/state.sh`:

```bash
# Host-side task state records. One JSON file per in-flight task.

state_dir() { echo "$AP_HOME/state"; }

state_path() {
  echo "$(state_dir)/$(echo "$1" | tr '/' '_')__$2.json"
}

state_write() {
  local repo="$1" num="$2" cid="$3" log_dir="$4"
  mkdir -p "$(state_dir)"
  jq -n --arg repo "$repo" --arg issue "$num" --arg cid "$cid" \
        --arg log_dir "$log_dir" --argjson now "$(date +%s)" \
    '{repo: $repo, issue: $issue, container_id: $cid, log_dir: $log_dir, started_at: $now}' \
    > "$(state_path "$repo" "$num")"
}

state_get() { jq -r ".$2" "$1"; }

state_deadline_exceeded() {
  local started now
  started=$(state_get "$1" started_at)
  now=$(date +%s)
  [ $(( now - started )) -gt $(( AP_MAX_WALL_MIN * 60 )) ]
}

state_all() {
  [ -d "$(state_dir)" ] && find "$(state_dir)" -name '*.json' || true
}
```

`lib/container.sh`:

```bash
# Container runtime abstraction. AP_RUNTIME is the runtime command (docker).
# Swapping to a VM-based runtime later means replacing these three functions.

container_start() {
  local repo="$1" num="$2" log_dir="$3"
  local auth_env
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    auth_env="CLAUDE_CODE_OAUTH_TOKEN=$AP_ANTHROPIC_TOKEN"
  else
    auth_env="ANTHROPIC_API_KEY=$AP_ANTHROPIC_TOKEN"
  fi
  "$AP_RUNTIME" run -d \
    -e "AP_REPO=$repo" \
    -e "AP_ISSUE=$num" \
    -e "AP_MAX_USD=$AP_MAX_USD" \
    -e "AP_DRY_RUN=${AP_DRY_RUN:-0}" \
    -e "GH_TOKEN=$AP_GH_TOKEN" \
    -e "$auth_env" \
    -v "$log_dir:/work/artifacts" \
    "$AP_IMAGE"
}

container_running() {
  [ "$("$AP_RUNTIME" inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}

container_kill() {
  "$AP_RUNTIME" kill "$1" > /dev/null 2>&1 || true
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/state.bats tests/container.bats`
Expected: `7 tests, 0 failures`

- [ ] **Step 5: Commit**

```bash
git add lib/state.sh lib/container.sh tests/state.bats tests/container.bats
git commit -m "feat: add task state records and container runtime abstraction"
```

---

### Task 5: CLI エントリポイント bin/aidd-autopilot (run / status / init-repo)

**Files:**
- Create: `bin/aidd-autopilot`, `tests/cli.bats`

**Interfaces:**
- Consumes: Task 2-4 の全関数
- Produces:
  - `aidd-autopilot run <repo> <issue> [--dry-run]` — ラベルを `aidd:running` にし、ログディレクトリを作り、コンテナを起動して状態ファイルを書く。`--dry-run` はラベル変更・状態ファイルなしで前面実行 (`run --rm`)
  - `aidd-autopilot status` — 実行中タスクの一覧を表示
  - `aidd-autopilot init-repo <repo>` — 状態・size ラベル8種をリポジトリに作成 (冪等)
  - `aidd-autopilot poll` — Task 6 で実装 (この時点ではスタブで `not implemented` を出して exit 1)

- [ ] **Step 1: 失敗するテストを書く**

`tests/cli.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export AP_HOME="$BATS_TEST_TMPDIR/aphome"
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":["o/r"],"github_token":"ghp_x","anthropic_auth_mode":"oauth","anthropic_token":"sk_x"}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  export AP_CONFIG="$BATS_TEST_TMPDIR/config.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:run" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "run" ] && echo "cid-run"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
}

@test "run transitions label, starts container, writes state" {
  run "$REPO_ROOT/bin/aidd-autopilot" run o/r 5
  [ "$status" -eq 0 ]
  grep -q -- "--add-label aidd:running" "$MOCK_LOG"
  grep -q "^run -d" "$MOCK_LOG" || grep -q " run -d " <(sed 's/^/ /' "$MOCK_LOG")
  [ -f "$AP_HOME/state/o_r__5.json" ]
}

@test "run --dry-run does not touch labels or state" {
  run "$REPO_ROOT/bin/aidd-autopilot" run o/r 5 --dry-run
  [ "$status" -eq 0 ]
  ! grep -q -- "--add-label" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__5.json" ]
}

@test "init-repo creates all labels" {
  run "$REPO_ROOT/bin/aidd-autopilot" init-repo o/r
  [ "$status" -eq 0 ]
  [ "$(grep -c "label create" "$MOCK_LOG")" = "8" ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/cli.bats`
Expected: FAIL

- [ ] **Step 3: 実装**

`bin/aidd-autopilot`:

```bash
#!/bin/bash
set -euo pipefail

AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$AP_ROOT/lib/config.sh"
source "$AP_ROOT/lib/github.sh"
source "$AP_ROOT/lib/state.sh"
source "$AP_ROOT/lib/container.sh"

usage() {
  cat >&2 <<'EOF'
Usage: aidd-autopilot <command>
  poll                       run one watcher cycle (used by launchd)
  run <repo> <issue> [--dry-run]   start one task container
  status                     list in-flight tasks
  init-repo <repo>           create aidd:* labels on the repo
EOF
  exit 1
}

cmd_run() {
  local repo="$1" num="$2" dry="${3:-}"
  local ts log_dir
  ts=$(date +%Y%m%d-%H%M%S)
  log_dir="$AP_HOME/logs/$(echo "$repo" | tr '/' '_')/${num}-${ts}"
  mkdir -p "$log_dir"
  export GH_TOKEN="$AP_GH_TOKEN"
  if [ "$dry" = "--dry-run" ]; then
    AP_DRY_RUN=1 container_start_fg "$repo" "$num" "$log_dir"
    return
  fi
  gh_transition "$repo" "$num" "aidd:running"
  local cid
  cid=$(container_start "$repo" "$num" "$log_dir")
  state_write "$repo" "$num" "$cid" "$log_dir"
  echo "started: $repo#$num container=$cid logs=$log_dir"
}

# Foreground variant for dry runs: same env, --rm, no detach.
container_start_fg() {
  local repo="$1" num="$2" log_dir="$3" auth_env
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    auth_env="CLAUDE_CODE_OAUTH_TOKEN=$AP_ANTHROPIC_TOKEN"
  else
    auth_env="ANTHROPIC_API_KEY=$AP_ANTHROPIC_TOKEN"
  fi
  "$AP_RUNTIME" run --rm \
    -e "AP_REPO=$repo" -e "AP_ISSUE=$num" -e "AP_MAX_USD=$AP_MAX_USD" \
    -e "AP_DRY_RUN=1" -e "GH_TOKEN=$AP_GH_TOKEN" -e "$auth_env" \
    -v "$log_dir:/work/artifacts" "$AP_IMAGE"
}

cmd_status() {
  local f
  for f in $(state_all); do
    printf '%s#%s  container=%s  started=%s  logs=%s\n' \
      "$(state_get "$f" repo)" "$(state_get "$f" issue)" \
      "$(state_get "$f" container_id)" \
      "$(date -r "$(state_get "$f" started_at)" '+%H:%M:%S' 2>/dev/null || true)" \
      "$(state_get "$f" log_dir)"
  done
}

cmd_init_repo() {
  local repo="$1"
  export GH_TOKEN="$AP_GH_TOKEN"
  gh label create "aidd:run"        -R "$repo" --color 0E8A16 --description "queued for autopilot" --force
  gh label create "aidd:running"    -R "$repo" --color FBCA04 --description "autopilot in progress" --force
  gh label create "aidd:needs-info" -R "$repo" --color 1D76DB --description "autopilot asked questions" --force
  gh label create "aidd:blocked"    -R "$repo" --color B60205 --description "autopilot gave up, human needed" --force
  gh label create "aidd:done"       -R "$repo" --color 5319E7 --description "autopilot created a PR" --force
  gh label create "aidd:size-S"     -R "$repo" --color BFDADC --description "size override: small" --force
  gh label create "aidd:size-M"     -R "$repo" --color BFDADC --description "size override: medium" --force
  gh label create "aidd:size-L"     -R "$repo" --color BFDADC --description "size override: large" --force
}

main() {
  local cmd="${1:-}"
  shift || true
  config_load "${AP_CONFIG:-}"
  case "$cmd" in
    run)       cmd_run "$@" ;;
    status)    cmd_status ;;
    init-repo) cmd_init_repo "$@" ;;
    poll)      echo "poll: not implemented" >&2; exit 1 ;;
    *)         usage ;;
  esac
}

main "$@"
```

Run: `chmod +x bin/aidd-autopilot`

注意: `config_load "${AP_CONFIG:-}"` が空引数で呼ばれるとデフォルトパスを使う。Task 2 の `config_load` は `${1:-...}` で既に対応済み。

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/cli.bats`
Expected: `3 tests, 0 failures`

- [ ] **Step 5: Commit**

```bash
git add bin/aidd-autopilot tests/cli.bats
git commit -m "feat: add CLI with run/status/init-repo subcommands"
```

---

### Task 6: poll サブコマンド (Watcher 本体: 監督・再開・投入)

**Files:**
- Modify: `bin/aidd-autopilot` (poll スタブを実装に置換)
- Test: `tests/poll.bats`

**Interfaces:**
- Consumes: Task 2-5 の全関数
- Produces: `aidd-autopilot poll` — 1回のポーリングサイクル。処理順: (1) 実行中タスクの監督 → (2) needs-info の再開 → (3) 新規タスクの投入 (実行中が無い場合のみ1件)

**poll の仕様 (実装とテストの正):**

1. **監督**: 各状態ファイルについて
   - コンテナ実行中 かつ 期限超過 → `container_kill` → Issue がまだ `aidd:running` なら `aidd:blocked` に遷移+タイムアウト報告コメント → 状態ファイル削除
   - コンテナ停止済み → Issue のラベルを確認。まだ `aidd:running` なら (Driver が終端遷移せず死んだ = クラッシュ) `aidd:blocked` に遷移+クラッシュ報告コメント。状態ファイル削除
2. **再開**: 各リポジトリの `aidd:needs-info` Issue について、`gh_last_comment_is_human` なら `aidd:run` に遷移
3. **投入**: 状態ファイルが1つも無い場合のみ、全リポジトリを順に見て最初の `aidd:run` Issue を `cmd_run` する
4. 多重起動防止: `$AP_HOME/poll.lock` を mkdir で取得。取れなければ即 exit 0

- [ ] **Step 1: 失敗するテストを書く**

`tests/poll.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export AP_HOME="$BATS_TEST_TMPDIR/aphome"
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":["o/r"],"github_token":"ghp_x","anthropic_auth_mode":"oauth","anthropic_token":"sk_x"}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  export AP_CONFIG="$BATS_TEST_TMPDIR/config.json"
  chmod_all() { chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"; }
}

@test "poll dispatches first aidd:run issue when idle" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:run"*) echo "12" ;;
  *"--label aidd:needs-info"*) : ;;
  *"--json labels"*) echo "aidd:run" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "run" ] && echo "cid-12"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ -f "$AP_HOME/state/o_r__12.json" ]
}

@test "poll does not dispatch while a task is in flight" {
  mkdir -p "$AP_HOME/state"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:run"*) echo "12" ;;
  *"--json labels"*) echo "aidd:running" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$2" = "-f" ] || [ "$1" = "inspect" ] && echo "true"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  ! grep -q "run -d" "$MOCK_LOG"
}

@test "poll reaps crashed container as blocked" {
  mkdir -p "$AP_HOME/state"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  *"--label"*) : ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "inspect" ] && echo "false"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
}

@test "poll resumes needs-info issue with human reply" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--label aidd:needs-info"*) echo "7" ;;
  *"--label aidd:run "*|*"--label aidd:run"*) : ;;
  *"--json comments"*) echo "here is my answer" ;;
  *"--json labels"*) echo "aidd:needs-info" ;;
esac
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--add-label aidd:run" "$MOCK_LOG"
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/poll.bats`
Expected: FAIL (`poll: not implemented`)

- [ ] **Step 3: 実装**

`bin/aidd-autopilot` の `poll)` 行を `poll) cmd_poll ;;` に置き換え、以下の関数群を `cmd_status` の後に追加:

```bash
_reap_task() {
  local f="$1" reason="$2" repo num
  repo=$(state_get "$f" repo)
  num=$(state_get "$f" issue)
  if [ "$(gh_state_label "$repo" "$num")" = "aidd:running" ]; then
    gh_transition "$repo" "$num" "aidd:blocked"
    gh_comment "$repo" "$num" "$reason

ログ: \`$(state_get "$f" log_dir)\` を確認してください。対処後に \`aidd:run\` ラベルで再投入できます。"
  fi
  rm -f "$f"
}

cmd_poll() {
  mkdir "$AP_HOME/poll.lock" 2>/dev/null || exit 0
  trap 'rmdir "$AP_HOME/poll.lock"' EXIT
  export GH_TOKEN="$AP_GH_TOKEN"
  local f repo num

  # 1. Supervise in-flight tasks.
  for f in $(state_all); do
    local cid
    cid=$(state_get "$f" container_id)
    if container_running "$cid"; then
      if state_deadline_exceeded "$f"; then
        container_kill "$cid"
        _reap_task "$f" "実行時間の上限 (${AP_MAX_WALL_MIN}分) を超えたため停止しました。"
      fi
    else
      _reap_task "$f" "コンテナが終端遷移せずに終了しました (クラッシュまたは認証エラーの可能性)。"
    fi
  done

  # 2. Resume needs-info issues that got a human reply.
  for repo in $AP_REPOS; do
    for num in $(gh_issues_with_label "$repo" "aidd:needs-info"); do
      if gh_last_comment_is_human "$repo" "$num"; then
        gh_transition "$repo" "$num" "aidd:run"
      fi
    done
  done

  # 3. Dispatch one new task if idle (Phase 1: max concurrency = 1).
  if [ -z "$(state_all)" ]; then
    for repo in $AP_REPOS; do
      num=$(gh_issues_with_label "$repo" "aidd:run" | head -1)
      if [ -n "$num" ]; then
        cmd_run "$repo" "$num"
        break
      fi
    done
  fi
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/poll.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add bin/aidd-autopilot tests/poll.bats
git commit -m "feat: implement poll cycle with supervision, resume, and dispatch"
```

---

### Task 7: launchd テンプレートとインストールスクリプト

**Files:**
- Create: `launchd/com.aidd-autopilot.watcher.plist.template`, `scripts/install-launchd.sh`

**Interfaces:**
- Consumes: `bin/aidd-autopilot poll`
- Produces: `scripts/install-launchd.sh` — plist を `~/Library/LaunchAgents/` に生成して `launchctl load` する

- [ ] **Step 1: テンプレートを作成**

`launchd/com.aidd-autopilot.watcher.plist.template`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.aidd-autopilot.watcher</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>__AP_ROOT__/bin/aidd-autopilot poll</string>
  </array>
  <key>StartInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>__AP_HOME__/watcher.out.log</string>
  <key>StandardErrorPath</key><string>__AP_HOME__/watcher.err.log</string>
</dict>
</plist>
```

- [ ] **Step 2: インストールスクリプトを作成**

`scripts/install-launchd.sh`:

```bash
#!/bin/bash
# Render the launchd template and (re)load the watcher agent.
set -euo pipefail

AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"
PLIST="$HOME/Library/LaunchAgents/com.aidd-autopilot.watcher.plist"

mkdir -p "$AP_HOME" "$HOME/Library/LaunchAgents"
sed -e "s|__AP_ROOT__|$AP_ROOT|g" -e "s|__AP_HOME__|$AP_HOME|g" \
  "$AP_ROOT/launchd/com.aidd-autopilot.watcher.plist.template" > "$PLIST"

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "watcher installed: polls every 60s. logs: $AP_HOME/watcher.{out,err}.log"
```

Run: `chmod +x scripts/install-launchd.sh`

- [ ] **Step 3: 構文検証**

Run: `bash -n scripts/install-launchd.sh && sed -e "s|__AP_ROOT__|/tmp|g" -e "s|__AP_HOME__|/tmp|g" launchd/com.aidd-autopilot.watcher.plist.template | plutil -lint -`
Expected: `stdin: OK`

- [ ] **Step 4: Commit**

```bash
git add launchd/ scripts/install-launchd.sh
git commit -m "feat: add launchd watcher template and installer"
```

---

### Task 8: Runner イメージ (Dockerfile + ビルドスクリプト)

**Files:**
- Create: `image/Dockerfile`, `scripts/build-image.sh`

**Interfaces:**
- Consumes: `pipeline/` 一式 (Task 9-14 で作るが、COPY 対象としてここで枠を確保。この時点では driver.sh のプレースホルダを置く)
- Produces: イメージ `aidd-autopilot-runner:latest`。ENTRYPOINT は `/opt/aidd-autopilot/pipeline/driver.sh`。aidd/superpowers プラグイン導入済み

- [ ] **Step 1: driver プレースホルダと Dockerfile を作成**

`pipeline/driver.sh` (Task 10 で置き換わる仮実装):

```bash
#!/bin/bash
set -euo pipefail
echo "driver: placeholder — pipeline not implemented yet" >&2
exit 1
```

Run: `chmod +x pipeline/driver.sh`

`image/Dockerfile`:

```dockerfile
FROM node:22-bookworm

# Base tooling: git, gh, jq, ripgrep, python3 (aidd hooks use python3).
RUN apt-get update && apt-get install -y --no-install-recommends \
      git jq ripgrep python3 ca-certificates curl \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y gh \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code

RUN useradd -m runner
USER runner
ENV HOME=/home/runner

# Bake in the plugins the pipeline depends on. Marketplaces are public repos;
# no credentials are used or stored at build time.
RUN claude plugin marketplace add chun-mura/aidd \
 && claude plugin marketplace add obra/superpowers-marketplace \
 && claude plugin install aidd@aidd \
 && claude plugin install superpowers@superpowers-marketplace

COPY --chown=runner lib/github.sh /opt/aidd-autopilot/lib/github.sh
COPY --chown=runner pipeline/ /opt/aidd-autopilot/pipeline/

WORKDIR /work
ENTRYPOINT ["/opt/aidd-autopilot/pipeline/driver.sh"]
```

`scripts/build-image.sh`:

```bash
#!/bin/bash
set -euo pipefail
AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
docker build -f "$AP_ROOT/image/Dockerfile" -t aidd-autopilot-runner:latest "$AP_ROOT"
```

Run: `chmod +x scripts/build-image.sh`

- [ ] **Step 2: ビルドして検証**

Run: `scripts/build-image.sh`
Expected: ビルド成功

Run: `docker run --rm --entrypoint bash aidd-autopilot-runner:latest -c "claude --version && gh --version | head -1 && claude plugin list 2>/dev/null | grep -E 'aidd|superpowers'"`
Expected: claude のバージョン、gh のバージョン、aidd と superpowers がプラグイン一覧に出る

注意: `claude plugin install` が対話確認を要求してビルドが止まる場合は、`yes | claude plugin install ...` を試し、それでも駄目なら `~/.claude/plugins/` にマーケットプレイスを git clone して `installed_plugins.json` を直接生成する方式に切り替える (その場合はこのタスクのコミット前に Dockerfile を修正)。

- [ ] **Step 3: Commit**

```bash
git add image/Dockerfile scripts/build-image.sh pipeline/driver.sh
git commit -m "feat: add runner image with claude code and plugins baked in"
```

---

### Task 9: pipeline/common.sh — claude 呼出ラッパーとコスト管理

**Files:**
- Create: `pipeline/common.sh`, `tests/pipeline_common.bats`

**Interfaces:**
- Consumes: 環境変数 `AP_REPO` `AP_ISSUE` `AP_MAX_USD`。`/opt/aidd-autopilot/lib/github.sh` (コンテナ内) または `$REPO_ROOT/lib/github.sh` (テスト時)
- Produces:
  - `ap_log <msg>` — タイムスタンプ付きで stderr と `$ART/driver.log` に出力
  - `ap_claude <phase> <prompt_file> [max_turns=80]` — `/work/repo` で claude をヘッドレス実行。生JSONを `$ART/<phase>.claude.json` に保存、累積コストを `$ART/usage.json` に記録。予算超過なら exit code 42
  - `ap_finish <label> <comment_body> [question]` — 終端遷移: `gh_transition` + `gh_comment` + `$ART/FINALIZED` に label を書く
  - グローバル `ART` (`${ART:-/work/artifacts}`) — テスト時に差替可能

- [ ] **Step 1: 失敗するテストを書く**

`tests/pipeline_common.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo '{"result":"ok","total_cost_usd":'"${MOCK_COST:-0.5}"'}'
EOF
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in *"--json labels"*) echo "aidd:running" ;; esac
EOF
  chmod +x "$MOCK_BIN/claude" "$MOCK_BIN/gh"
  echo "test prompt" > "$BATS_TEST_TMPDIR/p.md"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
}

@test "ap_claude saves raw json and accumulates cost" {
  ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ -f "$ART/triage.claude.json" ]
  [ "$(jq -r '.total_usd' "$ART/usage.json")" = "0.5" ]
  ap_claude design "$BATS_TEST_TMPDIR/p.md"
  [ "$(jq -r '.total_usd' "$ART/usage.json")" = "1" ]
}

@test "ap_claude fails with 42 when budget exceeded" {
  export MOCK_COST=11
  run ap_claude triage "$BATS_TEST_TMPDIR/p.md"
  [ "$status" -eq 42 ]
}

@test "ap_claude passes skip-permissions and max-turns" {
  ap_claude triage "$BATS_TEST_TMPDIR/p.md" 30
  grep -q -- "--dangerously-skip-permissions" "$MOCK_LOG"
  grep -q -- "--max-turns 30" "$MOCK_LOG"
}

@test "ap_finish transitions label and writes FINALIZED" {
  ap_finish "aidd:done" "PR created"
  grep -q -- "--add-label aidd:done" "$MOCK_LOG"
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/pipeline_common.bats`
Expected: FAIL

- [ ] **Step 3: 実装**

`pipeline/common.sh`:

```bash
# Shared helpers for pipeline phases running inside the container.
# Requires lib/github.sh to be sourced first.

ART="${ART:-/work/artifacts}"
AP_WORKDIR="${AP_WORKDIR:-/work/repo}"

ap_log() {
  printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$1" | tee -a "$ART/driver.log" >&2
}

# Run one headless claude session for a phase. Prompt gets a context header
# so every phase knows the repo, issue, and branch without templating.
ap_claude() {
  local phase="$1" prompt_file="$2" max_turns="${3:-80}"
  local out="$ART/$phase.claude.json"
  ap_log "phase $phase: starting claude session"
  {
    printf 'Repository: %s\nIssue: #%s\nBranch: aidd/issue-%s\nArtifacts dir: %s\n\n' \
      "$AP_REPO" "$AP_ISSUE" "$AP_ISSUE" "$ART"
    cat "$prompt_file"
  } | (cd "$AP_WORKDIR" && claude -p \
        --dangerously-skip-permissions \
        --output-format json \
        --max-turns "$max_turns") > "$out"

  local cost total
  cost=$(jq -r '.total_cost_usd // 0' "$out")
  total=$(jq -r '.total_usd // 0' "$ART/usage.json" 2>/dev/null || echo 0)
  total=$(echo "$total + $cost" | bc)
  jq -n --argjson t "$total" '{total_usd: $t}' > "$ART/usage.json"
  ap_log "phase $phase: done (cost=\$$cost, total=\$$total)"

  if [ "$(echo "$total > $AP_MAX_USD" | bc)" = "1" ]; then
    ap_log "budget exceeded: \$$total > \$$AP_MAX_USD"
    return 42
  fi
}

# Terminal transition: label + comment + FINALIZED marker. The watcher treats
# an exited container without FINALIZED-driven label change as a crash.
ap_finish() {
  local label="$1" body="$2" kind="${3:-}"
  gh_transition "$AP_REPO" "$AP_ISSUE" "$label"
  gh_comment "$AP_REPO" "$AP_ISSUE" "$body" "$kind"
  echo "$label" > "$ART/FINALIZED"
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/pipeline_common.bats`
Expected: `4 tests, 0 failures`

- [ ] **Step 5: Commit**

```bash
git add pipeline/common.sh tests/pipeline_common.bats
git commit -m "feat: add claude session wrapper with cost budget and terminal transitions"
```

---

### Task 10: pipeline/driver.sh — フェーズ順序制御とクラッシュ安全性

**Files:**
- Modify: `pipeline/driver.sh` (プレースホルダを置換)
- Test: `tests/driver.bats`

**Interfaces:**
- Consumes: 環境変数 `AP_REPO` `AP_ISSUE` `AP_MAX_USD` `AP_DRY_RUN` `GH_TOKEN`、`pipeline/common.sh`、`lib/github.sh`、各フェーズ関数 (Task 11-14 が `pipeline/phases.sh` に実装。このタスクではスタブを作る)
- Produces:
  - `pipeline/driver.sh` — ENTRYPOINT。クローン→ブランチ→フェーズ実行→終端遷移
  - `pipeline/phases.sh` — フェーズ関数の置き場 (このタスクではスタブ: `phase_triage` `phase_design` `phase_implement` `phase_verify` `phase_review_and_pr` が `echo not-implemented; return 1`)
  - フェーズ間契約: `$ART/triage.json` = `{"ambiguous":bool,"questions":[string],"size":"S"|"M"|"L","summary":string}`

**driver の仕様:**

1. `gh repo clone` で `/work/repo` にクローン、`aidd/issue-N` ブランチ作成 (リモートに既存ならチェックアウト)。git identity 設定
2. `phase_triage` 実行 → `$ART/triage.json` を検証
3. `AP_DRY_RUN=1` なら triage 結果をコメントして正常終了 (ラベル変更なし)
4. ambiguous なら: `gh_question_rounds >= 2` → blocked 終端。それ以外 → 質問コメント + needs-info 終端
5. size 決定: Issue の `aidd:size-*` ラベル優先、無ければ triage の判定
6. M/L なら `phase_design`。失敗 → blocked 終端
7. `phase_implement` → `phase_verify` (リトライは phase 内) → `phase_review_and_pr`
8. どこかで異常終了したら trap で: WIP ブランチを push (コミットがあれば) + blocked 終端 (未終端の場合のみ)

- [ ] **Step 1: 失敗するテストを書く**

`tests/driver.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_DRY_RUN=0
  export AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  # Stub out clone: pre-create a git repo the driver will treat as cloned.
  git init -q "$AP_WORKDIR" && (cd "$AP_WORKDIR" && git commit -q --allow-empty -m init)
  export AP_SKIP_CLONE=1
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  *"--json comments"*) echo "" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
}

run_driver() {
  run bash "$REPO_ROOT/pipeline/driver.sh"
}

@test "ambiguous triage posts questions and finalizes needs-info" {
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() {
  echo '{"ambiguous":true,"questions":["Q1?","Q2?"],"size":"M","summary":"s"}' > "$ART/triage.json"
}
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:needs-info" ]
  grep -q -- "--add-label aidd:needs-info" "$MOCK_LOG"
}

@test "clear small task runs implement/verify/pr and finalizes done" {
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_design() { echo "design should not run for S" >> "$ART/calls"; return 1; }
phase_implement() { echo implement >> "$ART/calls"; }
phase_verify() { echo verify >> "$ART/calls"; }
phase_review_and_pr() { echo pr >> "$ART/calls"; ap_finish "aidd:done" "PR: url"; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
  ! grep -q design "$ART/calls"
  grep -q implement "$ART/calls"
}

@test "phase failure finalizes blocked via trap" {
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_implement() { return 1; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
}

@test "dry run comments triage and exits without label change" {
  export AP_DRY_RUN=1
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"M","summary":"dry"}' > "$ART/triage.json"; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 0 ]
  ! grep -q -- "--add-label" "$MOCK_LOG"
  grep -q "issue comment" "$MOCK_LOG"
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/driver.bats`
Expected: FAIL (placeholder が exit 1)

- [ ] **Step 3: 実装**

`pipeline/phases.sh` (スタブ。Task 11-14 で順次実装):

```bash
# Pipeline phase implementations. Sourced by driver.sh.
phase_triage()        { echo "phase_triage: not implemented" >&2; return 1; }
phase_design()        { echo "phase_design: not implemented" >&2; return 1; }
phase_implement()     { echo "phase_implement: not implemented" >&2; return 1; }
phase_verify()        { echo "phase_verify: not implemented" >&2; return 1; }
phase_review_and_pr() { echo "phase_review_and_pr: not implemented" >&2; return 1; }
```

`pipeline/driver.sh`:

```bash
#!/bin/bash
# Container entrypoint: run one issue through the pipeline.
set -euo pipefail

AP_PIPE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$AP_PIPE/../lib/github.sh" 2>/dev/null || source "$AP_PIPE/../../lib/github.sh"
source "$AP_PIPE/common.sh"
source "${AP_PHASES_OVERRIDE:-$AP_PIPE/phases.sh}"

BRANCH="aidd/issue-$AP_ISSUE"

finalize_blocked_on_error() {
  local code=$?
  [ -f "$ART/FINALIZED" ] && exit "$code"
  ap_log "driver failed (exit $code); finalizing as blocked"
  if [ -d "$AP_WORKDIR/.git" ] && (cd "$AP_WORKDIR" && [ -n "$(git log origin/HEAD..HEAD 2>/dev/null || true)" ]); then
    (cd "$AP_WORKDIR" && git push -u origin "$BRANCH" 2>/dev/null) || true
  fi
  local reason="パイプラインが異常終了しました (exit $code)。"
  [ "$code" -eq 42 ] && reason="トークン予算 (\$$AP_MAX_USD) を超過したため停止しました。"
  ap_finish "aidd:blocked" "$reason

進捗はブランチ \`$BRANCH\` とアーティファクト (usage.json / driver.log) を確認してください。" || true
  exit "$code"
}
trap finalize_blocked_on_error ERR

clone_and_branch() {
  [ "${AP_SKIP_CLONE:-0}" = "1" ] && { cd "$AP_WORKDIR"; return; }
  gh repo clone "$AP_REPO" "$AP_WORKDIR" -- --quiet
  cd "$AP_WORKDIR"
  git config user.name "aidd-autopilot"
  git config user.email "aidd-autopilot@users.noreply.github.com"
  if git ls-remote --exit-code --heads origin "$BRANCH" > /dev/null 2>&1; then
    git checkout "$BRANCH"
  else
    git checkout -b "$BRANCH"
  fi
}

main() {
  mkdir -p "$ART"
  ap_log "task start: $AP_REPO#$AP_ISSUE"
  clone_and_branch

  phase_triage
  jq -e '.ambiguous != null and .size != null' "$ART/triage.json" > /dev/null

  local ambiguous size summary
  ambiguous=$(jq -r '.ambiguous' "$ART/triage.json")
  summary=$(jq -r '.summary' "$ART/triage.json")

  if [ "${AP_DRY_RUN:-0}" = "1" ]; then
    gh_comment "$AP_REPO" "$AP_ISSUE" "[dry-run] triage 結果:
- 規模: $(jq -r '.size' "$ART/triage.json")
- 曖昧: $ambiguous
- 要約: $summary"
    echo "dry-run" > "$ART/FINALIZED"
    return
  fi

  if [ "$ambiguous" = "true" ]; then
    if [ "$(gh_question_rounds "$AP_REPO" "$AP_ISSUE")" -ge 2 ]; then
      ap_finish "aidd:blocked" "質問を2往復しても要件が確定しませんでした。対話で要件を固めてから \`aidd:run\` で再投入してください。"
      return
    fi
    local questions
    questions=$(jq -r '.questions[] | "- " + .' "$ART/triage.json")
    ap_finish "aidd:needs-info" "着手前に確認したい点があります。回答コメントを頂ければ自動で再開します。

$questions" "question"
    return
  fi

  local size
  size=$(gh_size_label "$AP_REPO" "$AP_ISSUE")
  [ -z "$size" ] && size=$(jq -r '.size' "$ART/triage.json")
  ap_log "size: $size"

  if [ "$size" != "S" ]; then
    phase_design
  fi
  phase_implement
  phase_verify
  phase_review_and_pr
}

main
```

注意 (テスト互換): テストは `AP_PHASES_OVERRIDE` でスタブ phases を差し込み、`AP_SKIP_CLONE=1` でクローンを飛ばす。ソース行は リポジトリ直下 (`lib/github.sh`) とコンテナ内 (`/opt/aidd-autopilot/lib/github.sh`) の両レイアウトに対応している。

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/driver.bats`
Expected: `4 tests, 0 failures`

- [ ] **Step 5: Commit**

```bash
git add pipeline/driver.sh pipeline/phases.sh tests/driver.bats
git commit -m "feat: add pipeline driver with phase sequencing and crash-safe finalization"
```

---

### Task 11: Triage フェーズ

**Files:**
- Modify: `pipeline/phases.sh` (`phase_triage` を実装)
- Create: `pipeline/prompts/triage.md`
- Test: `tests/phase_triage.bats`

**Interfaces:**
- Consumes: `ap_claude`、`gh_issue_context`
- Produces: `phase_triage` — Issue コンテキストを `$ART/issue.json` に保存し、claude に `$ART/triage.json` を書かせ、スキーマ検証する

- [ ] **Step 1: プロンプトを書く**

`pipeline/prompts/triage.md`:

```markdown
You are the triage phase of an autonomous development pipeline. The GitHub
issue you must assess is in the artifacts dir as `issue.json` (title, body,
comments). Comments may contain earlier questions from this pipeline
(marked `aidd-autopilot:question`) and human answers — treat answers as
part of the requirements.

Explore the repository as needed to ground your judgment. Then write the
file `triage.json` in the artifacts dir with EXACTLY this JSON shape and
nothing else:

{
  "ambiguous": <true if open questions would change what gets built>,
  "questions": [<questions for the issue author, in Japanese, empty if not ambiguous>],
  "size": "<S: small fix, no design needed | M: needs a design doc | L: large, needs design and careful decomposition>",
  "summary": "<one-sentence task summary in Japanese>"
}

Rules:
- Only mark ambiguous for questions whose answers change the implementation.
  Prefer sensible defaults for trivial choices.
- If humans already answered previous questions, do not re-ask them.
- Do not write any code in this phase.
```

- [ ] **Step 2: 失敗するテストを書く**

`tests/phase_triage.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json title,body,comments"*) echo '{"title":"t","body":"b","comments":[]}' ;;
esac
EOF
  # claude mock writes triage.json like the real session would.
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
echo '{"ambiguous":false,"questions":[],"size":"S","summary":"ok"}' > "$ART/triage.json"
echo '{"result":"done","total_cost_usd":0.1}'
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/claude"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

@test "phase_triage saves issue context and validates triage.json" {
  phase_triage
  [ -f "$ART/issue.json" ]
  [ "$(jq -r '.size' "$ART/triage.json")" = "S" ]
}

@test "phase_triage fails on invalid triage.json" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo 'not json' > "$ART/triage.json"
echo '{"result":"bad","total_cost_usd":0.1}'
EOF
  chmod +x "$MOCK_BIN/claude"
  run phase_triage
  [ "$status" -ne 0 ]
}
```

- [ ] **Step 3: 失敗を確認**

Run: `bats tests/phase_triage.bats`
Expected: FAIL (`not implemented`)

- [ ] **Step 4: 実装**

`pipeline/phases.sh` の `phase_triage` を置換:

```bash
phase_triage() {
  gh_issue_context "$AP_REPO" "$AP_ISSUE" > "$ART/issue.json"
  ap_claude triage "$AP_PIPE/prompts/triage.md" 40
  jq -e '(.ambiguous | type) == "boolean"
         and (.questions | type) == "array"
         and (.size | IN("S","M","L"))
         and (.summary | type) == "string"' "$ART/triage.json" > /dev/null \
    || { ap_log "triage.json failed schema validation"; return 1; }
}
```

注意: `AP_PIPE` は driver.sh が設定する。単体テストでは `phases.sh` のソース元が `$REPO_ROOT/pipeline` なので、`pipeline/phases.sh` の先頭に fallback を追加する:

```bash
AP_PIPE="${AP_PIPE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
```

- [ ] **Step 5: テストが通ることを確認**

Run: `bats tests/phase_triage.bats && bats tests/driver.bats`
Expected: 全 PASS

- [ ] **Step 6: Commit**

```bash
git add pipeline/phases.sh pipeline/prompts/triage.md tests/phase_triage.bats
git commit -m "feat: implement triage phase with ambiguity and size classification"
```

---

### Task 12: Design フェーズ (M/L のみ)

**Files:**
- Modify: `pipeline/phases.sh` (`phase_design` を実装)
- Create: `pipeline/prompts/design.md`
- Test: `tests/phase_design.bats`

**Interfaces:**
- Consumes: `ap_claude`、`$ART/issue.json`、`$ART/triage.json`
- Produces: `phase_design` — 成功時 `$ART/design_result.json` = `{"status":"approved","doc_path":"docs/design/..."}`。`status` が `approved` 以外なら return 1 (driver の trap が blocked にする)

- [ ] **Step 1: プロンプトを書く**

`pipeline/prompts/design.md`:

```markdown
You are the design phase. The task is described in `issue.json` and
`triage.json` in the artifacts dir.

1. Use the Skill tool to run `aidd:design-doc` for this task. Save the design
   under `docs/design/` in the repository as that command specifies.
2. Use the Skill tool to run `aidd:design-review` on the produced design.
3. If the review finds critical issues, fix the design and re-run the review.
   You may re-review at most 2 times (3 review runs total).
4. Commit the design doc to the current branch.
5. Write `design_result.json` in the artifacts dir:
   {"status": "approved" | "rejected", "doc_path": "<repo-relative path>"}
   Use "approved" only if the final review passed without critical findings.
   If rejected, include "reason": "<why, in Japanese>".
```

- [ ] **Step 2: 失敗するテストを書く**

`tests/phase_design.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo '{"status":"approved","doc_path":"docs/design/x.md"}' > "$ART/design_result.json"
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

@test "phase_design succeeds when review approved" {
  phase_design
  [ "$(jq -r '.status' "$ART/design_result.json")" = "approved" ]
}

@test "phase_design fails when review rejected" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo '{"status":"rejected","doc_path":"docs/design/x.md","reason":"broken"}' > "$ART/design_result.json"
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
  run phase_design
  [ "$status" -ne 0 ]
}
```

- [ ] **Step 3: 失敗を確認**

Run: `bats tests/phase_design.bats`
Expected: FAIL

- [ ] **Step 4: 実装**

`pipeline/phases.sh` の `phase_design` を置換:

```bash
phase_design() {
  ap_claude design "$AP_PIPE/prompts/design.md" 120
  jq -e '.status == "approved"' "$ART/design_result.json" > /dev/null \
    || { ap_log "design was not approved: $(jq -r '.reason // "no reason"' "$ART/design_result.json")"; return 1; }
}
```

- [ ] **Step 5: テストが通ることを確認**

Run: `bats tests/phase_design.bats`
Expected: `2 tests, 0 failures`

- [ ] **Step 6: Commit**

```bash
git add pipeline/phases.sh pipeline/prompts/design.md tests/phase_design.bats
git commit -m "feat: implement design phase with aidd design-doc and review loop"
```

---

### Task 13: Implement + Verify フェーズ (検証リトライ付き)

**Files:**
- Modify: `pipeline/phases.sh` (`phase_implement` と `phase_verify` を実装)
- Create: `pipeline/prompts/implement.md`, `pipeline/prompts/verify.md`
- Test: `tests/phase_verify.bats`

**Interfaces:**
- Consumes: `ap_claude`、`$ART/issue.json`、`$ART/design_result.json` (M/L のみ存在)
- Produces:
  - `phase_implement` — 実装+コミット。`$ART/summary.md` (PR 本文用の変更概要) を書かせる
  - `phase_verify` — `$ART/verify_result.json` = `{"status":"pass"|"fail","details":string}`。fail なら修正セッションを挟んで最大3回試行。3回 fail で return 1

- [ ] **Step 1: プロンプトを書く**

`pipeline/prompts/implement.md`:

```markdown
You are the implementation phase. The task is in `issue.json` in the
artifacts dir. If `design_result.json` exists there, follow the design doc
it points to (repo-relative path).

1. Use the Skill tool to run `superpowers:test-driven-development` and follow
   it: write failing tests first, then implement. Commit frequently with
   clear English messages on the current branch.
2. Keep changes minimal. Do not refactor unrelated code.
3. When done, write `summary.md` in the artifacts dir: a Japanese summary of
   what changed and why, suitable for a PR body (bullet list, no headings).
```

`pipeline/prompts/verify.md`:

```markdown
You are the verification phase. Verify the work on the current branch.

1. Discover how this project runs its checks (look for package.json scripts,
   Makefile, CI config) and run the test suite, linter, and build if present.
2. Use the Skill tool to run `aidd:test-perspectives` against the diff of this
   branch, and add any missing important test cases it reveals.
3. If anything fails, fix it and re-run until green or you conclude you
   cannot fix it.
4. Write `verify_result.json` in the artifacts dir:
   {"status": "pass" | "fail", "details": "<what was run and the outcome, in Japanese>"}
   Overwrite it if it already exists. "pass" requires every check you ran to
   be green.
```

- [ ] **Step 2: 失敗するテストを書く**

`tests/phase_verify.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART" "$BATS_TEST_TMPDIR/repo"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10 AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

# claude mock: emits results from a queue file, one JSON status per line.
install_claude_queue() {
  printf '%s\n' "$@" > "$BATS_TEST_TMPDIR/queue"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
status=$(head -1 "$BATS_TEST_TMPDIR_QUEUE")
sed -i '' 1d "$BATS_TEST_TMPDIR_QUEUE" 2>/dev/null || sed -i 1d "$BATS_TEST_TMPDIR_QUEUE"
echo "{\"status\":\"$status\",\"details\":\"d\"}" > "$ART/verify_result.json"
echo '{"result":"ok","total_cost_usd":0.1}'
EOF
  chmod +x "$MOCK_BIN/claude"
  export BATS_TMPDIR_QUEUE="$BATS_TEST_TMPDIR/queue"
  sed -i '' "s|\$BATS_TEST_TMPDIR_QUEUE|$BATS_TEST_TMPDIR/queue|g" "$MOCK_BIN/claude" 2>/dev/null \
    || sed -i "s|\$BATS_TEST_TMPDIR_QUEUE|$BATS_TEST_TMPDIR/queue|g" "$MOCK_BIN/claude"
}

@test "phase_verify passes on first green run" {
  install_claude_queue pass
  phase_verify
  [ "$(jq -r '.status' "$ART/verify_result.json")" = "pass" ]
}

@test "phase_verify retries then passes" {
  install_claude_queue fail pass
  phase_verify
  [ "$(jq -r '.status' "$ART/verify_result.json")" = "pass" ]
}

@test "phase_verify gives up after 3 attempts" {
  install_claude_queue fail fail fail
  run phase_verify
  [ "$status" -ne 0 ]
}
```

- [ ] **Step 3: 失敗を確認**

Run: `bats tests/phase_verify.bats`
Expected: FAIL

- [ ] **Step 4: 実装**

`pipeline/phases.sh` の `phase_implement` と `phase_verify` を置換:

```bash
phase_implement() {
  ap_claude implement "$AP_PIPE/prompts/implement.md" 200
}

phase_verify() {
  local attempt
  for attempt in 1 2 3; do
    ap_claude "verify-$attempt" "$AP_PIPE/prompts/verify.md" 120
    if jq -e '.status == "pass"' "$ART/verify_result.json" > /dev/null; then
      return 0
    fi
    ap_log "verify attempt $attempt failed: $(jq -r '.details' "$ART/verify_result.json")"
  done
  return 1
}
```

- [ ] **Step 5: テストが通ることを確認**

Run: `bats tests/phase_verify.bats`
Expected: `3 tests, 0 failures`

- [ ] **Step 6: Commit**

```bash
git add pipeline/phases.sh pipeline/prompts/implement.md pipeline/prompts/verify.md tests/phase_verify.bats
git commit -m "feat: implement TDD implementation phase and verify phase with retry"
```

---

### Task 14: Review + PR フェーズ

**Files:**
- Modify: `pipeline/phases.sh` (`phase_review_and_pr` を実装)
- Create: `pipeline/prompts/review.md`
- Test: `tests/phase_pr.bats`

**Interfaces:**
- Consumes: `ap_claude` `ap_finish`、`$ART/triage.json` `$ART/summary.md` `$ART/verify_result.json`、あれば `$ART/design_result.json`
- Produces: `phase_review_and_pr` — aidd:reviewer で検収→ブランチ push→`gh pr create`→`aidd:done` 終端。PR 本文に Issue リンク (`Closes #N`)・規模・設計書パス・検証結果・検収結果を含む

- [ ] **Step 1: プロンプトを書く**

`pipeline/prompts/review.md`:

```markdown
You are the self-review phase. The original task is in `issue.json` in the
artifacts dir.

1. Dispatch the `aidd:reviewer` agent to check the deliverable on this branch
   against the issue requirements (and the design doc if `design_result.json`
   exists in the artifacts dir).
2. If the reviewer finds real problems, fix them, re-run the project's tests,
   and commit the fixes.
3. Write `review_verdict.json` in the artifacts dir:
   {"status": "approved" | "fixed" | "concerns",
    "notes": "<reviewer findings and what you did about them, in Japanese>"}
   Use "concerns" only for issues you could not fix; they will be surfaced in
   the PR body for the human reviewer.
```

- [ ] **Step 2: 失敗するテストを書く**

`tests/phase_pr.bats`:

```bash
load test_helper

setup() {
  setup_mock_bin
  export ART="$BATS_TEST_TMPDIR/artifacts"
  mkdir -p "$ART"
  export AP_REPO="o/r" AP_ISSUE=5 AP_MAX_USD=10
  export AP_WORKDIR="$BATS_TEST_TMPDIR/repo"
  git init -q "$AP_WORKDIR" && (cd "$AP_WORKDIR" && git commit -q --allow-empty -m init && git checkout -q -b aidd/issue-5)
  echo '{"ambiguous":false,"questions":[],"size":"S","summary":"要約"}' > "$ART/triage.json"
  echo '- 変更点A' > "$ART/summary.md"
  echo '{"status":"pass","details":"tests green"}' > "$ART/verify_result.json"
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
echo '{"status":"approved","notes":"問題なし"}' > "$ART/review_verdict.json"
echo '{"result":"ok","total_cost_usd":0.1}'
EOF
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  "pr create"*) cat > "$BATS_TEST_TMPDIR/prbody.txt"; echo "https://github.com/o/r/pull/99" ;;
  *"--json labels"*) echo "aidd:running" ;;
esac
EOF
  cat > "$MOCK_BIN/git" <<'EOF'
#!/bin/bash
echo "git $*" >> "$MOCK_LOG"
command -v /usr/bin/git > /dev/null && case "$1" in push) exit 0 ;; *) exec /usr/bin/git "$@" ;; esac
EOF
  chmod +x "$MOCK_BIN/claude" "$MOCK_BIN/gh" "$MOCK_BIN/git"
  source "$REPO_ROOT/lib/github.sh"
  source "$REPO_ROOT/pipeline/common.sh"
  source "$REPO_ROOT/pipeline/phases.sh"
}

@test "phase_review_and_pr pushes, creates PR with issue link, finalizes done" {
  phase_review_and_pr
  grep -q "git push" "$MOCK_LOG"
  grep -q "pr create" "$MOCK_LOG"
  grep -q "Closes #5" "$BATS_TEST_TMPDIR/prbody.txt"
  grep -q "tests green" "$BATS_TEST_TMPDIR/prbody.txt"
  [ "$(cat "$ART/FINALIZED")" = "aidd:done" ]
}
```

- [ ] **Step 3: 失敗を確認**

Run: `bats tests/phase_pr.bats`
Expected: FAIL

- [ ] **Step 4: 実装**

`pipeline/phases.sh` の `phase_review_and_pr` を置換:

```bash
phase_review_and_pr() {
  ap_claude review "$AP_PIPE/prompts/review.md" 120

  local branch="aidd/issue-$AP_ISSUE" title body design_line=""
  title="$(jq -r '.summary' "$ART/triage.json") (#$AP_ISSUE)"
  if [ -f "$ART/design_result.json" ]; then
    design_line="- 設計書: \`$(jq -r '.doc_path' "$ART/design_result.json")\`"
  fi
  body=$(cat <<EOF
Closes #$AP_ISSUE

## 変更内容
$(cat "$ART/summary.md")

## パイプライン情報
- 規模判定: $(jq -r '.size' "$ART/triage.json")
$design_line
- 検証: $(jq -r '.details' "$ART/verify_result.json")
- 自己検収: $(jq -r '.notes' "$ART/review_verdict.json")

🤖 Generated by aidd-autopilot
EOF
)
  (cd "$AP_WORKDIR" && git push -u origin "$branch")
  local pr_url
  pr_url=$(cd "$AP_WORKDIR" && echo "$body" | gh pr create -R "$AP_REPO" \
    --title "$title" --head "$branch" --body-file -)
  ap_finish "aidd:done" "PR を作成しました: $pr_url"
}
```

- [ ] **Step 5: テストが通ることを確認**

Run: `bats tests/phase_pr.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 6: イメージを再ビルドして中身を確認**

Run: `scripts/build-image.sh && docker run --rm --entrypoint bash aidd-autopilot-runner:latest -c "ls /opt/aidd-autopilot/pipeline/prompts/ && bash -n /opt/aidd-autopilot/pipeline/driver.sh && echo SYNTAX_OK"`
Expected: プロンプト5ファイルが並び、`SYNTAX_OK`

- [ ] **Step 7: Commit**

```bash
git add pipeline/phases.sh pipeline/prompts/review.md tests/phase_pr.bats
git commit -m "feat: implement self-review and PR creation phase"
```

---

### Task 15: README と e2e スモークテスト手順

**Files:**
- Create: `README.md`, `docs/e2e-smoke.md`

**Interfaces:**
- Consumes: 全タスクの成果物

- [ ] **Step 1: README を書く**

`README.md`:

```markdown
# aidd-autopilot

GitHub Issue にラベルを付けると、隔離コンテナ内のヘッドレス Claude Code が
triage→設計→実装→検証→PR作成まで自動で行う。マージ判断は人間が行う。

設計書: `docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md`

## 前提

- macOS + Docker (または OrbStack)
- `gh` `jq` `bats` (`brew install gh jq bats-core`)
- Anthropic 認証: `claude setup-token` で発行した OAuth トークン、または API キー
- GitHub: fine-grained PAT (対象リポジトリの contents / pull requests / issues の Read+Write のみ)
- 対象リポジトリの main にブランチ保護 (直 push 禁止) を設定しておくこと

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
- 規模を指定したい場合は `aidd:size-S/M/L` ラベルを併用 (無指定なら自動判定)
- エージェントが質問した場合 (`aidd:needs-info`) はコメントで回答すると自動再開
- 詰まった場合 (`aidd:blocked`) は報告コメントとログ (`~/.aidd-autopilot/logs/`) を確認し、
  対処後に `aidd:run` を付け直す
- 安全確認だけしたい場合: `bin/aidd-autopilot run <repo> <issue> --dry-run`
- 状況確認: `bin/aidd-autopilot status`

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
```

- [ ] **Step 2: e2e スモークテスト手順を書く**

`docs/e2e-smoke.md`:

```markdown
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

## 各シナリオ共通の確認

- `usage.json` にコストが記録されている
- コンテナが残っていない (`docker ps -a` が空)
- 状態ファイル (`~/.aidd-autopilot/state/`) が残っていない
```

- [ ] **Step 3: 全テスト実行**

Run: `bats tests/`
Expected: 全 PASS

- [ ] **Step 4: Commit**

```bash
git add README.md docs/e2e-smoke.md
git commit -m "docs: add README and e2e smoke test guide"
```

---

## Self-Review 結果

- **Spec coverage**: Watcher/ポーリング (T6-7)、Runner イメージ (T8)、Pipeline Driver とフェーズ分離 (T10-14)、認証注入と oauth/api_key 切替 (T4)、ラベル状態機械 (T3, T6, T10)、needs-info 2往復上限 (T10)、検証リトライ3回 (T13)、design-review 再レビュー2回 (T12 プロンプト)、ウォールクロック上限 (T6)、トークン予算 (T9)、dry-run (T5, T10)、status コマンド (T5)、ログ保存 (T4-5)、e2e fixture (T15)、main 保護・PAT 最小権限 (README, T15)。レート上限起因の自動再試行1回は Phase 1 では「クラッシュ扱い→blocked コメントに認証・レート可能性を明記」(T6) に簡略化した — spec の意図 (人間が原因を区別できること) は satisfies
- **Placeholder scan**: なし。Task 8 の plugin install 失敗時の代替手順は具体的な切替先を明記済み
- **Type consistency**: `triage.json` / `design_result.json` / `verify_result.json` / `review_verdict.json` のスキーマは定義箇所 (T10-14) と消費箇所で一致。関数名は lib 定義 (T2-4) と使用箇所 (T5-6, T9-14) で一致
