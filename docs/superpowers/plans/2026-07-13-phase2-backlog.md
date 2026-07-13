# Phase 2 Backlog Resolution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Phase 1 最終レビューで据え置いた13項目 (堅牢性・driver ハード上限・再現性・テスト・クリーンアップ) を解消する。

**Architecture:** 既存構成 (bin/aidd-autopilot + lib/*.sh + pipeline/*) への修正のみで、新コンポーネントは追加しない。唯一の構造変更は設計フェーズを generate / review / fix の3セッションに分割し、再レビュー回数のループ制御を driver 側コード (`pipeline/phases.sh`) に移すこと。

**Tech Stack:** bash + jq、bats-core (ユニットテスト)、Docker。既存のモックパターン (tests/test_helper.bash の `setup_mock_bin`) に従う。

## Global Constraints

- Spec: `docs/superpowers/specs/2026-07-13-phase2-backlog-design.md`
- 既存の43テストを緑のまま維持する。各項目 red → green の TDD
- コード内コメント・コミットメッセージは英語。ドキュメントは日本語
- 実行ファイルは `set -euo pipefail`。lib はソースされる前提で set しない
- 認証情報をイメージ・argv に載せない (値なし `-e NAME` パススルーを維持)
- `gh_state_label` の単一値契約は変更しない (`_reap_task` が単一値前提の等価比較で使用)
- 状態ラベル: `aidd:run` `aidd:running` `aidd:needs-info` `aidd:blocked` `aidd:done`
- macOS (Docker Desktop / OrbStack) で動作すること。`stat` は `-f`/`-c` 両対応パターンを使う (lib/config.sh 参照)

## File Structure

```
lib/config.sh          # A-4: 型検証追加
lib/github.sh          # A-3: _gh_state_labels_all + gh_transition / A-5: author filter
lib/container.sh       # E-1: _container_build_run_args 抽出、container_start_fg 移設先
bin/aidd-autopilot     # A-1: lock奪取 / A-2: cmd_run順序 / D-4: reapスキップログ / E-1: fg削除
pipeline/driver.sh     # B: 却下理由の反映 / C-2: ART書込チェック
pipeline/phases.sh     # B: phase_design のループ制御
pipeline/prompts/design-generate.md  # B: 新規 (design.md を3分割)
pipeline/prompts/design-review.md    # B: 新規
pipeline/prompts/design-fix.md       # B: 新規
pipeline/prompts/design.md           # B: 削除
image/Dockerfile       # C-2: /work chown
.dockerignore          # C-1: 新規
```

---

### Task 1: A-4 config 型検証

**Files:**
- Modify: `lib/config.sh`
- Test: `tests/config.bats`

**Interfaces:**
- Produces: `config_load` は数値フィールド (`max_wall_clock_minutes` / `max_usd_per_task` / `container_pids_limit`) に文字列が、`container_memory` に数値が、`repos` に配列以外が来た場合、フィールド名入りのエラーを stderr に出して 1 を返す

- [ ] **Step 1: 失敗するテストを書く**

`tests/config.bats` の末尾に追加:

```bash
@test "config_load rejects string max_usd_per_task" {
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":["o/r"],"github_token":"g","anthropic_auth_mode":"oauth","anthropic_token":"s","max_usd_per_task":"10"}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  run config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$status" -eq 1 ]
  [[ "$output" == *"max_usd_per_task"* ]]
}

@test "config_load rejects numeric container_memory" {
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":["o/r"],"github_token":"g","anthropic_auth_mode":"oauth","anthropic_token":"s","container_memory":4}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  run config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$status" -eq 1 ]
  [[ "$output" == *"container_memory"* ]]
}

@test "config_load rejects non-array repos" {
  cat > "$BATS_TEST_TMPDIR/config.json" <<'EOF'
{"repos":"o/r","github_token":"g","anthropic_auth_mode":"oauth","anthropic_token":"s"}
EOF
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  run config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$status" -eq 1 ]
  [[ "$output" == *"repos"* ]]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/config.bats`
Expected: 新規3件が FAIL (現状は型不正でも 0 を返すか、`.repos[]` の jq エラーになる)

- [ ] **Step 3: 実装**

`lib/config.sh` の JSON validity チェック (`if ! jq -e . "$path" ...` ブロック) の直後、`AP_REPOS=...` の前に挿入:

```bash
  # Type-check before extraction: a string where a number is expected makes
  # later comparisons silently false (e.g. an unlimited budget).
  local type_errors
  type_errors=$(jq -r '
    def bad(name; cond): if cond then name else empty end;
    [ bad("repos"; (.repos | type) != "array"),
      bad("max_wall_clock_minutes"; ((.max_wall_clock_minutes // 120) | type) != "number"),
      bad("max_usd_per_task"; ((.max_usd_per_task // 10) | type) != "number"),
      bad("container_pids_limit"; ((.container_pids_limit // 512) | type) != "number"),
      bad("container_memory"; ((.container_memory // "4g") | type) != "string")
    ] | join(", ")' "$path")
  if [ -n "$type_errors" ]; then
    echo "aidd-autopilot: config fields have wrong types: $type_errors" >&2
    return 1
  fi
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/config.bats`
Expected: `7 tests, 0 failures`

- [ ] **Step 5: 全テストと Commit**

Run: `bats tests/`
Expected: 全テスト PASS (46 tests)

```bash
git add lib/config.sh tests/config.bats
git commit -m "fix: reject config fields with wrong JSON types

A string max_usd_per_task made the budget comparison silently false,
disabling the per-task spending cap."
```

---

### Task 2: A-3 gh_transition の2枚ラベル防止 + D-5 自己修復テスト

**Files:**
- Modify: `lib/github.sh`
- Test: `tests/github.bats`, `tests/poll.bats`

**Interfaces:**
- Consumes: `_gh_labels <repo> <num>` (既存)
- Produces:
  - `_gh_state_labels_all <repo> <num>` — size を除く `aidd:` 状態ラベルを全行出力。ラベル取得失敗時は非0
  - `gh_transition <repo> <num> <to>` — ラベル取得失敗時は何も変更せず非0。既存の状態ラベル全てを remove して to を add
  - **`gh_state_label` は変更しない** (単一値契約維持、`_reap_task` が依存)

- [ ] **Step 1: 失敗するテストを書く**

`tests/github.bats` の末尾に追加:

```bash
@test "gh_transition removes all state labels when two are present" {
  install_gh_mock '
  "issue view 5 -R o/r --json labels --jq .labels[].name") printf "aidd:running\naidd:needs-info\naidd:size-M\n" ;;
  *) exit 0 ;;'
  gh_transition "o/r" 5 "aidd:blocked"
  grep -q -- "--remove-label aidd:running" "$MOCK_LOG"
  grep -q -- "--remove-label aidd:needs-info" "$MOCK_LOG"
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  run grep -q -- "--remove-label aidd:size-M" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "gh_transition does not re-remove the target label" {
  install_gh_mock '
  "issue view 5 -R o/r --json labels --jq .labels[].name") printf "aidd:running\naidd:blocked\n" ;;
  *) exit 0 ;;'
  gh_transition "o/r" 5 "aidd:blocked"
  run grep -q -- "--remove-label aidd:blocked" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
}

@test "gh_transition aborts without editing when label query fails" {
  install_gh_mock '
  "issue view"*) exit 1 ;;
  *) exit 0 ;;'
  run gh_transition "o/r" 5 "aidd:blocked"
  [ "$status" -ne 0 ]
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}
```

`tests/poll.bats` の末尾に追加 (D-5):

```bash
@test "poll reap self-heals an issue wearing two state labels" {
  mkdir -p "$AP_HOME/state" "$BATS_TEST_TMPDIR/l"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"'"$BATS_TEST_TMPDIR"'/l",started_at:'"$(date +%s)"'}' \
    > "$AP_HOME/state/o_r__9.json"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) printf "aidd:running\naidd:needs-info\n" ;;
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
  grep -q -- "--remove-label aidd:running" "$MOCK_LOG"
  grep -q -- "--remove-label aidd:needs-info" "$MOCK_LOG"
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/github.bats tests/poll.bats`
Expected: 新規4件が FAIL (現状は `head -1` で1枚しか remove しない / 取得失敗でも `|| true` で続行)

- [ ] **Step 3: 実装**

`lib/github.sh` の `gh_transition` を以下に置き換え、直前に `_gh_state_labels_all` を追加:

```bash
# All aidd: state labels (size excluded), one per line. Unlike
# gh_state_label this propagates a failed label query, and it may return
# more than one line; gh_state_label keeps its single-value contract for
# callers like _reap_task.
_gh_state_labels_all() {
  local labels
  labels=$(_gh_labels "$1" "$2") || return 1
  echo "$labels" | grep '^aidd:' | grep -v '^aidd:size-' || true
}

gh_transition() {
  local repo="$1" num="$2" to="$3" current args=() label
  # Abort if we cannot read current labels: blindly adding would leave two
  # state labels on the issue. The caller retries on the next poll cycle.
  current=$(_gh_state_labels_all "$repo" "$num") || {
    echo "gh_transition: failed to read labels for $repo#$num" >&2
    return 1
  }
  while IFS= read -r label; do
    if [ -n "$label" ] && [ "$label" != "$to" ]; then
      args+=(--remove-label "$label")
    fi
  done <<< "$current"
  args+=(--add-label "$to")
  gh issue edit "$num" -R "$repo" "${args[@]}"
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/github.bats tests/poll.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add lib/github.sh tests/github.bats tests/poll.bats
git commit -m "fix: make gh_transition remove every state label and fail hard on query errors

A transient gh failure used to fall through || true and stack a second
state label; head -1 then only ever removed one. gh_state_label keeps
its single-value contract for _reap_task."
```

---

### Task 3: A-5 author_association フィルタ

**Files:**
- Modify: `lib/github.sh`
- Test: `tests/github.bats`, `tests/poll.bats` (既存モックの更新)

**Interfaces:**
- Produces: `gh_last_comment_is_human <repo> <num>` — 「マーカー無し **かつ** authorAssociation が OWNER/MEMBER/COLLABORATOR」のときのみ exit 0

- [ ] **Step 1: 失敗するテストを書く**

`tests/github.bats` の既存テスト `gh_last_comment_is_human detects human reply` を以下に置き換え (assoc ケースを追加)、その下に新テストを追加:

```bash
@test "gh_last_comment_is_human detects trusted human reply" {
  install_gh_mock '
  *"authorAssociation"*) echo "OWNER" ;;
  "issue view 5 -R o/r --json comments"*) echo "a human reply" ;;
  *) exit 0 ;;'
  gh_last_comment_is_human "o/r" 5
}

@test "gh_last_comment_is_human rejects untrusted association" {
  install_gh_mock '
  *"authorAssociation"*) echo "NONE" ;;
  "issue view 5 -R o/r --json comments"*) echo "a human reply" ;;
  *) exit 0 ;;'
  run gh_last_comment_is_human "o/r" 5
  [ "$status" -ne 0 ]
}
```

`tests/poll.bats` の既存テスト `poll resumes needs-info issue with human reply` の gh モック case に、`*"--json comments"*` 行の**直前**に1行追加:

```bash
  *"authorAssociation"*) echo "OWNER" ;;
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/github.bats`
Expected: `rejects untrusted association` が FAIL (現状は本文マーカーのみで判定)

- [ ] **Step 3: 実装**

`lib/github.sh` の `gh_last_comment_is_human` を以下に置き換え、`_gh_last_comment_body` の直後にヘルパーを追加:

```bash
_gh_last_comment_assoc() {
  gh issue view "$2" -R "$1" --json comments \
    --jq 'if (.comments | length) == 0 then "" else .comments[-1].authorAssociation end'
}

# Resume only on replies we trust: no agent marker, and the author must be
# OWNER/MEMBER/COLLABORATOR so drive-by comments cannot restart a task.
gh_last_comment_is_human() {
  local body assoc
  body=$(_gh_last_comment_body "$1" "$2")
  [ -n "$body" ] || return 1
  [[ "$body" != *"$AP_MARKER"* ]] || return 1
  assoc=$(_gh_last_comment_assoc "$1" "$2")
  case "$assoc" in
    OWNER|MEMBER|COLLABORATOR) return 0 ;;
    *) return 1 ;;
  esac
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/github.bats tests/poll.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add lib/github.sh tests/github.bats tests/poll.bats
git commit -m "feat: gate needs-info resume on trusted author association

Only OWNER/MEMBER/COLLABORATOR replies restart a task, so drive-by
comments cannot trigger a run once repos go public."
```

---

### Task 4: E-1 コンテナ起動引数の重複解消

**Files:**
- Modify: `lib/container.sh`, `bin/aidd-autopilot`
- Test: `tests/container.bats`

**Interfaces:**
- Produces:
  - `_container_build_run_args <repo> <num> <log_dir>` (lib/container.sh 内部) — 共有 `docker run` 引数をグローバル配列 `CONTAINER_RUN_ARGS` に構築し、シークレットを実名で export する
  - `container_start_fg <repo> <num> <log_dir>` — **lib/container.sh に移設**。`AP_DRY_RUN=1` を自身で設定し `run --rm` で前面実行
  - `bin/aidd-autopilot` から `container_start_fg` 定義を削除 (呼び出しは残る)
- 挙動変更 (意図的): fg にも `--security-opt no-new-privileges` / `--memory` / `--pids-limit` が付く

- [ ] **Step 1: 失敗するテストを書く**

`tests/container.bats` の末尾に追加:

```bash
@test "container_start_fg shares env wiring and resource limits" {
  container_start_fg "o/r" 5 "/tmp/logs/5" > /dev/null
  grep -q "run --rm" "$MOCK_LOG"
  grep -q -- "-e GH_TOKEN" "$MOCK_LOG"
  run grep -q "ghp_x" "$MOCK_LOG"; [ "$status" -ne 0 ]
  grep -q -- "-e CLAUDE_CODE_OAUTH_TOKEN" "$MOCK_LOG"
  grep -q -- "-e AP_DRY_RUN=1" "$MOCK_LOG"
  grep -q -- "--pids-limit 512" "$MOCK_LOG"
  grep -q -- "-v /tmp/logs/5:/work/artifacts" "$MOCK_LOG"
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/container.bats`
Expected: FAIL (`container_start_fg: command not found` — 現在は bin 内にのみ定義)

- [ ] **Step 3: 実装**

`lib/container.sh` の `container_start` を以下に置き換え (共通引数を抽出し、`container_start_fg` を追加):

```bash
# Build the shared `docker run` argument list into CONTAINER_RUN_ARGS and
# export secrets under their target names so docker inherits them via a
# value-less `-e NAME`, keeping tokens out of argv (visible via ps /
# docker inspect .Args). Shared by container_start and container_start_fg
# so the wiring cannot drift between the two.
_container_build_run_args() {
  local repo="$1" num="$2" log_dir="$3" auth_var
  export GH_TOKEN="$AP_GH_TOKEN"
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    export CLAUDE_CODE_OAUTH_TOKEN="$AP_ANTHROPIC_TOKEN"
    auth_var="CLAUDE_CODE_OAUTH_TOKEN"
  else
    export ANTHROPIC_API_KEY="$AP_ANTHROPIC_TOKEN"
    auth_var="ANTHROPIC_API_KEY"
  fi
  CONTAINER_RUN_ARGS=(
    --security-opt no-new-privileges
    --memory "$AP_MEMORY"
    --pids-limit "$AP_PIDS_LIMIT"
    -e "AP_REPO=$repo"
    -e "AP_ISSUE=$num"
    -e "AP_MAX_USD=$AP_MAX_USD"
    -e "AP_DRY_RUN=${AP_DRY_RUN:-0}"
    -e GH_TOKEN
    -e "$auth_var"
    -v "$log_dir:/work/artifacts"
  )
}

container_start() {
  _container_build_run_args "$1" "$2" "$3"
  "$AP_RUNTIME" run -d "${CONTAINER_RUN_ARGS[@]}" "$AP_IMAGE"
}

# Foreground variant for dry runs: same wiring, --rm, no detach.
container_start_fg() {
  local AP_DRY_RUN=1
  _container_build_run_args "$1" "$2" "$3"
  "$AP_RUNTIME" run --rm "${CONTAINER_RUN_ARGS[@]}" "$AP_IMAGE"
}
```

`bin/aidd-autopilot` から `container_start_fg` 関数定義 (コメント `# Foreground variant for dry runs: ...` から関数閉じ括弧まで) を削除し、`cmd_run` の dry-run 分岐を以下に変更:

```bash
  if [ "$dry" = "--dry-run" ]; then
    container_start_fg "$repo" "$num" "$log_dir"
    return
  fi
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/container.bats tests/cli.bats && bats tests/`
Expected: 全テスト PASS (cli.bats の dry-run テストは `run --rm` を引き続き検証)

- [ ] **Step 5: Commit**

```bash
git add lib/container.sh bin/aidd-autopilot tests/container.bats
git commit -m "refactor: share docker run argument wiring between detached and fg starts

container_start_fg duplicated the env/mount/secret wiring and had
already drifted (no resource limits). Single builder ends the drift."
```

---

### Task 5: A-2 cmd_run の順序入れ替えと失敗復旧 + D-6

**Files:**
- Modify: `bin/aidd-autopilot` (`cmd_run`)
- Test: `tests/cli.bats`

**Interfaces:**
- Consumes: `container_start` / `container_kill` / `container_remove` (lib/container.sh)、`state_write` (lib/state.sh)、`gh_transition` (lib/github.sh)
- Produces: `cmd_run` の新しい失敗セマンティクス:
  - `container_start` 失敗 → 何も変更されず非0 (Issue は `aidd:run` のまま次サイクル再試行)
  - `state_write` 失敗 → コンテナを kill+remove して非0 (無変更に復元)
  - `gh_transition` 失敗 → 続行 (state があるため二重投入されない。ラベルは driver の終端遷移で回復)

- [ ] **Step 1: 失敗するテストを書く**

`tests/cli.bats` の末尾に追加 (D-6):

```bash
@test "run kills the container and leaves labels/state untouched when state_write fails" {
  # A regular file where the state dir should be makes state_write fail.
  mkdir -p "$AP_HOME"
  touch "$AP_HOME/state"
  run "$REPO_ROOT/bin/aidd-autopilot" run o/r 5
  [ "$status" -ne 0 ]
  grep -q "kill cid-run" "$MOCK_LOG"
  grep -q "rm -f cid-run" "$MOCK_LOG"
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
}

@test "run leaves the label on aidd:run when container start fails" {
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
[ "$1" = "run" ] && exit 125
EOF
  chmod +x "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" run o/r 5
  [ "$status" -ne 0 ]
  run grep -q -- "--add-label" "$MOCK_LOG"
  [ "$status" -ne 0 ]
  [ ! -f "$AP_HOME/state/o_r__5.json" ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/cli.bats`
Expected: 新規2件が FAIL (現状はラベル遷移が先に走るため `--add-label` が記録される)

- [ ] **Step 3: 実装**

`bin/aidd-autopilot` の `cmd_run` の dry-run 分岐より後を以下に置き換え:

```bash
  # Order matters: start the container, record state, then flip the label.
  # Any failure before the flip leaves the issue on aidd:run for a clean
  # retry next cycle. A started container without a state record would be
  # re-dispatched every cycle, so kill it if state_write fails.
  local cid
  cid=$(container_start "$repo" "$num" "$log_dir")
  if ! state_write "$repo" "$num" "$cid" "$log_dir"; then
    container_kill "$cid"
    container_remove "$cid"
    echo "cmd_run: state_write failed; killed container $cid" >&2
    return 1
  fi
  # Label-only failure is tolerable: the state file prevents double
  # dispatch and the driver's terminal transition corrects the label.
  gh_transition "$repo" "$num" "aidd:running" || true
  echo "started: $repo#$num container=$cid logs=$log_dir"
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/cli.bats && bats tests/`
Expected: 全テスト PASS (既存の `run transitions label...` は順序が変わっても同じアサーションで通る)

- [ ] **Step 5: Commit**

```bash
git add bin/aidd-autopilot tests/cli.bats
git commit -m "fix: recover cleanly from every cmd_run failure point

Start container, write state, then flip the label. A docker failure now
leaves the issue queued; a state_write failure kills the container
instead of re-dispatching it every poll cycle."
```

---

### Task 6: A-1 poll.lock のステイル奪取

**Files:**
- Modify: `bin/aidd-autopilot` (`cmd_poll` 冒頭 + ヘルパー2関数)
- Test: `tests/poll.bats`

**Interfaces:**
- Produces:
  - `_poll_lock_stale <lock_dir>` — 所有 PID が死んでいる、または (PID 不明/生存でも) mtime が15分超なら exit 0
  - `_poll_lock_acquire` — lock 取得。ステイルなら奪取。取れなければ非0
  - lock ディレクトリに `pid` ファイルが入るため、解放は `rmdir` から `rm -rf` に変更

- [ ] **Step 1: 失敗するテストを書く**

`tests/poll.bats` の末尾に追加:

```bash
@test "poll takes over a lock whose owner is dead" {
  bash -c 'exit 0' & dead_pid=$!
  wait "$dead_pid" || true
  mkdir -p "$AP_HOME/poll.lock"
  echo "$dead_pid" > "$AP_HOME/poll.lock/pid"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--label aidd:needs-info" "$MOCK_LOG"
  [ ! -d "$AP_HOME/poll.lock" ]
}

@test "poll exits quietly while the lock owner is alive" {
  mkdir -p "$AP_HOME/poll.lock"
  echo $$ > "$AP_HOME/poll.lock/pid"
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ ! -s "$MOCK_LOG" ]
  [ -d "$AP_HOME/poll.lock" ]
}

@test "poll takes over a pid-less lock only after it goes stale" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  # Fresh pid-less lock: must NOT be stolen.
  mkdir -p "$AP_HOME/poll.lock"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  [ ! -s "$MOCK_LOG" ]
  # Aged beyond 15 minutes: must be stolen.
  touch -t 202601010000 "$AP_HOME/poll.lock"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q -- "--label aidd:needs-info" "$MOCK_LOG"
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/poll.bats`
Expected: `takes over` 系2件が FAIL (現状は mkdir 失敗で即 exit 0、SIGKILL 後は恒久停止)

- [ ] **Step 3: 実装**

`bin/aidd-autopilot` の `cmd_poll` の直前に追加:

```bash
# A poll cycle finishes in seconds, so a lock is stale when its recorded
# owner died (SIGKILL, reboot) or, with no live-owner evidence, when the
# lock is older than 15 minutes.
_poll_lock_stale() {
  local lock="$1" pid mtime
  pid=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  mtime=$(stat -f %m "$lock" 2>/dev/null || stat -c %Y "$lock" 2>/dev/null) || return 1
  [ $(( $(date +%s) - mtime )) -gt 900 ]
}

_poll_lock_acquire() {
  local lock="$AP_HOME/poll.lock"
  if mkdir "$lock" 2>/dev/null; then
    echo $$ > "$lock/pid"
    return 0
  fi
  if _poll_lock_stale "$lock"; then
    echo "poll: taking over stale lock" >&2
    rm -rf "$lock"
    mkdir "$lock" 2>/dev/null || return 1
    echo $$ > "$lock/pid"
    return 0
  fi
  return 1
}
```

`cmd_poll` の `mkdir "$AP_HOME/poll.lock" 2>/dev/null || exit 0` と `trap 'rmdir "$AP_HOME/poll.lock"' EXIT` の2行を以下に置き換え (直前の `mkdir -p "$AP_HOME"` は維持):

```bash
  _poll_lock_acquire || exit 0
  trap 'rm -rf "$AP_HOME/poll.lock"' EXIT
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/poll.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add bin/aidd-autopilot tests/poll.bats
git commit -m "fix: take over stale poll locks instead of halting forever

A SIGKILLed poll left its lock behind and silenced the watcher until
manual cleanup. Record the owner pid and steal the lock when the owner
is dead or the lock is over 15 minutes old."
```

---

### Task 7: D-4 reap スキップ時のログ出力

**Files:**
- Modify: `bin/aidd-autopilot` (`_reap_task`)
- Test: `tests/poll.bats` (既存テストにアサーション追加)

- [ ] **Step 1: 失敗するテストに更新**

`tests/poll.bats` の既存テスト `poll keeps state file when gh is unreachable during reap` の末尾に追加:

```bash
  [[ "$output" == *"keeping state"* ]]
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/poll.bats`
Expected: 該当テストが FAIL (現状は無言で return 0)

- [ ] **Step 3: 実装**

`bin/aidd-autopilot` の `_reap_task` 内、到達不能チェックの分岐に1行追加:

```bash
  if ! _gh_labels "$repo" "$num" > /dev/null; then
    echo "reap: gh unreachable for $repo#$num; keeping state for retry" >&2
    return 0
  fi
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/poll.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add bin/aidd-autopilot tests/poll.bats
git commit -m "fix: log a line when reap skips an unreachable issue

Permanent gh failures (deleted issue, revoked token) were invisible;
now each skipped cycle leaves a trace in watcher.err.log."
```

---

### Task 8: D-1 timeout+kill 分岐のテスト (テストのみ)

**Files:**
- Test: `tests/poll.bats`

- [ ] **Step 1: テストを書く**

`tests/poll.bats` の末尾に追加:

```bash
@test "poll kills and blocks a task past its wall-clock deadline" {
  mkdir -p "$AP_HOME/state" "$BATS_TEST_TMPDIR/l"
  jq -n '{repo:"o/r",issue:"9",container_id:"cid9",log_dir:"'"$BATS_TEST_TMPDIR"'/l",started_at:1000}' \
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
[ "$1" = "inspect" ] && echo "true"
EOF
  chmod +x "$MOCK_BIN/gh" "$MOCK_BIN/docker"
  run "$REPO_ROOT/bin/aidd-autopilot" poll
  [ "$status" -eq 0 ]
  grep -q "kill cid9" "$MOCK_LOG"
  grep -q -- "--add-label aidd:blocked" "$MOCK_LOG"
  grep -q "issue comment 9" "$MOCK_LOG"
  [ ! -f "$AP_HOME/state/o_r__9.json" ]
}
```

- [ ] **Step 2: テストが通ることを確認**

Run: `bats tests/poll.bats`
Expected: PASS (既存実装が正しければ緑。落ちたら実装のバグなので止まって報告)

- [ ] **Step 3: Commit**

```bash
git add tests/poll.bats
git commit -m "test: cover the deadline kill-and-block supervision branch"
```

---

### Task 9: B 設計フェーズの3分割とハード上限

**Files:**
- Modify: `pipeline/phases.sh` (`phase_design`)
- Create: `pipeline/prompts/design-generate.md`, `pipeline/prompts/design-review.md`, `pipeline/prompts/design-fix.md`
- Delete: `pipeline/prompts/design.md`
- Test: `tests/phase_design.bats` (全面書き換え)

**Interfaces:**
- Consumes: `ap_claude <phase> <prompt_file> [max_turns]` (pipeline/common.sh)
- Produces:
  - `phase_design` — レビュー最大3回 (初回 + 再レビュー2回)、修正セッション最大2回をコードで保証
  - アーティファクト: `design_doc.json` (`{"doc_path"}`, generate セッションが書く) / `design_review.json` (`{"critical", "findings"}`, review セッションが書く。driver が `design_review_$i.json` に複製) / `design_result.json` (既存スキーマ、**driver が書く**)
  - `phase_review_and_pr` は `design_result.json` の既存スキーマに依存しており無変更で動く

- [ ] **Step 1: 失敗するテストを書く**

`tests/phase_design.bats` を以下で全面置き換え:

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

# Mock claude that dispatches on the step marker it reads from the prompt
# on stdin. Reviews numbered strictly below CRITICAL_UNTIL report critical.
install_claude_mock() {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
input=$(cat)
if echo "$input" | grep -q "generation step"; then
  echo generate >> "$ART/calls"
  echo '{"doc_path":"docs/design/x.md"}' > "$ART/design_doc.json"
elif echo "$input" | grep -q "review step"; then
  n=$(( $(cat "$ART/review_count" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$ART/review_count"
  echo review >> "$ART/calls"
  if [ "$n" -lt "${CRITICAL_UNTIL:-0}" ]; then
    echo '{"critical":true,"findings":["f"]}' > "$ART/design_review.json"
  else
    echo '{"critical":false,"findings":[]}' > "$ART/design_review.json"
  fi
elif echo "$input" | grep -q "fix step"; then
  echo fix >> "$ART/calls"
fi
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
}

@test "phase_design approves when the first review is clean" {
  install_claude_mock
  export CRITICAL_UNTIL=0
  phase_design
  [ "$(jq -r '.status' "$ART/design_result.json")" = "approved" ]
  [ "$(jq -r '.doc_path' "$ART/design_result.json")" = "docs/design/x.md" ]
  [ -f "$ART/design_review_1.json" ]
  run grep -q fix "$ART/calls"
  [ "$status" -ne 0 ]
}

@test "phase_design fixes and re-reviews until clean" {
  install_claude_mock
  export CRITICAL_UNTIL=3
  phase_design
  [ "$(jq -r '.status' "$ART/design_result.json")" = "approved" ]
  [ "$(grep -c review "$ART/calls")" = "3" ]
  [ "$(grep -c fix "$ART/calls")" = "2" ]
  [ -f "$ART/design_review_3.json" ]
}

@test "phase_design rejects after two fix rounds" {
  install_claude_mock
  export CRITICAL_UNTIL=99
  run phase_design
  [ "$status" -ne 0 ]
  [ "$(jq -r '.status' "$ART/design_result.json")" = "rejected" ]
  jq -e '.reason' "$ART/design_result.json" > /dev/null
  [ "$(grep -c review "$ART/calls")" = "3" ]
  [ "$(grep -c fix "$ART/calls")" = "2" ]
}

@test "phase_design fails when the review artifact is malformed" {
  install_claude_mock
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
input=$(cat)
if echo "$input" | grep -q "generation step"; then
  echo '{"doc_path":"docs/design/x.md"}' > "$ART/design_doc.json"
elif echo "$input" | grep -q "review step"; then
  echo '{"wrong":"schema"}' > "$ART/design_review.json"
fi
echo '{"result":"ok","total_cost_usd":0.2}'
EOF
  chmod +x "$MOCK_BIN/claude"
  run phase_design
  [ "$status" -ne 0 ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/phase_design.bats`
Expected: 全件 FAIL (現状の `phase_design` は単一セッションで `design_result.json` をセッション側に書かせている)

- [ ] **Step 3: プロンプト3分割**

`pipeline/prompts/design-generate.md` (新規):

```markdown
You are the design phase (generation step). The task is described in
`issue.json` and `triage.json` in the artifacts dir.

1. Use the Skill tool to run `aidd:design-doc` for this task. Save the
   design under `docs/design/` in the repository as that command specifies.
2. Commit the design doc to the current branch.
3. Write `design_doc.json` in the artifacts dir:
   {"doc_path": "<repo-relative path to the design doc>"}

Do not run a design review; the driver schedules review sessions.
```

`pipeline/prompts/design-review.md` (新規):

```markdown
You are the design phase (review step). The design doc path is in
`design_doc.json` in the artifacts dir.

1. Use the Skill tool to run `aidd:design-review` on that design doc.
2. Write `design_review.json` in the artifacts dir:
   {"critical": true|false, "findings": ["<each finding, in Japanese>"]}
   Set "critical" to true only if the review found issues that must be
   fixed before implementation.

Do not modify the design doc in this step; fixes happen in a separate
session controlled by the driver.
```

`pipeline/prompts/design-fix.md` (新規):

```markdown
You are the design phase (fix step). The design doc path is in
`design_doc.json`; the findings to address are in `design_review.json`
in the artifacts dir.

1. Update the design doc so every critical finding is addressed.
2. Commit the updated design doc to the current branch.

Do not write design_review.json or design_result.json; the driver
controls the review loop.
```

`pipeline/prompts/design.md` を削除:

```bash
git rm pipeline/prompts/design.md
```

- [ ] **Step 4: phase_design を実装**

`pipeline/phases.sh` の `phase_design` を以下に置き換え:

```bash
# Design runs as generate -> (review -> fix)* with the retry cap enforced
# here, not in the prompt: at most 3 reviews (initial + 2 re-reviews) and
# 2 fix sessions. The driver, not the agent, writes design_result.json.
phase_design() {
  ap_claude design-generate "$AP_PIPE/prompts/design-generate.md" 120
  jq -e '(.doc_path | type) == "string"' "$ART/design_doc.json" > /dev/null \
    || { ap_log "design_doc.json failed schema validation"; return 1; }

  local i doc_path
  doc_path=$(jq -r '.doc_path' "$ART/design_doc.json")
  for i in 1 2 3; do
    rm -f "$ART/design_review.json"
    ap_claude "design-review-$i" "$AP_PIPE/prompts/design-review.md" 120
    jq -e '(.critical | type) == "boolean"' "$ART/design_review.json" > /dev/null 2>&1 \
      || { ap_log "design_review.json failed schema validation"; return 1; }
    cp "$ART/design_review.json" "$ART/design_review_$i.json"
    if [ "$(jq -r '.critical' "$ART/design_review.json")" = "false" ]; then
      jq -n --arg p "$doc_path" '{status: "approved", doc_path: $p}' \
        > "$ART/design_result.json"
      return 0
    fi
    if [ "$i" -lt 3 ]; then
      ap_claude "design-fix-$i" "$AP_PIPE/prompts/design-fix.md" 120
    fi
  done
  jq -n --arg p "$doc_path" \
    '{status: "rejected", doc_path: $p,
      reason: "設計レビューの重大指摘が2回の修正後も解消しませんでした"}' \
    > "$ART/design_result.json"
  return 1
}
```

- [ ] **Step 5: テストが通ることを確認**

Run: `bats tests/phase_design.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 6: Commit**

```bash
git add pipeline/phases.sh pipeline/prompts/design-generate.md \
  pipeline/prompts/design-review.md pipeline/prompts/design-fix.md tests/phase_design.bats
git commit -m "feat: enforce the design re-review cap in the driver

Split the design phase into generate/review/fix sessions. The loop cap
(3 reviews, 2 fixes) was soft prompt guidance; now the driver enforces
it and each review verdict survives as a numbered artifact."
```

---

### Task 10: B 却下理由を blocked コメントへ反映

**Files:**
- Modify: `pipeline/driver.sh` (`finalize_blocked_on_error`)
- Test: `tests/driver.bats`

- [ ] **Step 1: 失敗するテストを書く**

`tests/driver.bats` の末尾に追加:

```bash
@test "design rejection reason reaches the blocked comment" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"M","summary":"s"}' > "$ART/triage.json"; }
phase_design() {
  echo '{"status":"rejected","doc_path":"docs/design/x.md","reason":"重大指摘が解消しませんでした"}' > "$ART/design_result.json"
  return 1
}
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
  grep -q "重大指摘が解消しませんでした" "$BATS_TEST_TMPDIR/body.txt"
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/driver.bats`
Expected: 新規1件が FAIL (現状は汎用の「パイプラインが異常終了しました」のみ)

- [ ] **Step 3: 実装**

`pipeline/driver.sh` の `finalize_blocked_on_error` 内、reason 決定部を以下に置き換え:

```bash
  local reason="パイプラインが異常終了しました (exit $code)。"
  if [ "$code" -eq 42 ]; then
    reason="トークン予算 (\$$AP_MAX_USD) を超過したため停止しました。"
  elif [ "$(jq -r '.status' "$ART/design_result.json" 2>/dev/null)" = "rejected" ]; then
    reason="設計レビューで却下されました: $(jq -r '.reason // "詳細不明"' "$ART/design_result.json")"
  fi
```

- [ ] **Step 4: テストが通ることを確認**

Run: `bats tests/driver.bats && bats tests/`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add pipeline/driver.sh tests/driver.bats
git commit -m "feat: surface the design rejection reason in the blocked comment

The generated rejection reason used to be buried in driver.log while
the issue only said 'pipeline failed (exit 1)'."
```

---

### Task 11: D-2 / D-3 driver 失敗経路のテスト (テストのみ)

**Files:**
- Test: `tests/driver.bats`

- [ ] **Step 1: テストを書く**

`tests/driver.bats` の末尾に追加:

```bash
@test "budget exceeded exit 42 reports the budget message" {
  cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *"--json labels"*) echo "aidd:running" ;;
  "issue comment"*) cat > "$BATS_TEST_TMPDIR/body.txt" ;;
esac
EOF
  chmod +x "$MOCK_BIN/gh"
  cat > "$BATS_TEST_TMPDIR/phases.sh" <<'EOF'
phase_triage() { echo '{"ambiguous":false,"questions":[],"size":"S","summary":"s"}' > "$ART/triage.json"; }
phase_implement() { return 42; }
EOF
  export AP_PHASES_OVERRIDE="$BATS_TEST_TMPDIR/phases.sh"
  run_driver
  [ "$status" -eq 42 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
  grep -q "トークン予算" "$BATS_TEST_TMPDIR/body.txt"
}

@test "claude nonzero exit finalizes blocked through the real phases" {
  cat > "$MOCK_BIN/claude" <<'EOF'
#!/bin/bash
exit 3
EOF
  chmod +x "$MOCK_BIN/claude"
  run_driver
  [ "$status" -ne 0 ]
  [ "$(cat "$ART/FINALIZED")" = "aidd:blocked" ]
}
```

(2つ目は `AP_PHASES_OVERRIDE` を設定せず、実物の `phases.sh` + claude モックで `ap_claude` のパイプ失敗 → ERR trap 経路を通す)

- [ ] **Step 2: テストが通ることを確認**

Run: `bats tests/driver.bats`
Expected: PASS (落ちたら実装のバグなので止まって報告)

- [ ] **Step 3: Commit**

```bash
git add tests/driver.bats
git commit -m "test: cover budget-exceeded and claude-crash blocked paths"
```

---

### Task 12: C-1 .dockerignore + C-2 Linux への備え

**Files:**
- Create: `.dockerignore`
- Modify: `image/Dockerfile`, `pipeline/driver.sh` (`main` 冒頭)
- Test: `tests/driver.bats`

- [ ] **Step 1: 失敗するテストを書く**

`tests/driver.bats` の末尾に追加:

```bash
@test "driver exits early with a clear error when artifacts dir is unwritable" {
  chmod 555 "$ART"
  run_driver
  chmod 755 "$ART"
  [ "$status" -eq 1 ]
  [[ "$output" == *"not writable"* ]]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/driver.bats`
Expected: FAIL (現状は途中の ap_log で不明瞭に死ぬ)

- [ ] **Step 3: 実装**

`pipeline/driver.sh` の `main()` 冒頭の `mkdir -p "$ART"` を以下に置き換え:

```bash
  # Fail fast with a readable message when the bind mount is not writable
  # (UID/GID mismatch on Linux hosts). The watcher reaps this as a crash.
  mkdir -p "$ART" 2>/dev/null || true
  if ! { : > "$ART/.write-check"; } 2>/dev/null; then
    echo "driver: artifacts dir not writable: $ART (bind-mount ownership mismatch?)" >&2
    exit 1
  fi
  rm -f "$ART/.write-check"
```

`.dockerignore` (リポジトリルート、新規):

```
.git
.gitignore
.DS_Store
*.log
bin/
docs/
launchd/
scripts/
tests/
README.md
```

`image/Dockerfile` の `RUN useradd -m runner` の直後に追加:

```dockerfile
# Pre-create /work owned by runner so clones and bind mounts work on hosts
# where the directory would otherwise default to root ownership.
RUN mkdir -p /work && chown runner /work
```

- [ ] **Step 4: テストと構文検証**

Run: `bats tests/driver.bats && bats tests/ && bash -n pipeline/driver.sh`
Expected: 全テスト PASS

- [ ] **Step 5: Commit**

```bash
git add .dockerignore image/Dockerfile pipeline/driver.sh tests/driver.bats
git commit -m "fix: prepare the runner for non-macOS hosts and shrink build context

Own /work as runner, fail fast with a clear message when the artifacts
bind mount is unwritable, and stop shipping docs/tests into the image
build context."
```

---

### Task 13: 実機ゲート (マージ前必須・手動)

Dockerfile とラベル遷移に触れたため、モックでは検証できない実挙動を確認する。**全て成功するまでマージしない。**

- [ ] **Step 1: イメージ再ビルドと /work 検証**

Run: `scripts/build-image.sh`
Expected: ビルド成功

Run: `docker run --rm --entrypoint bash aidd-autopilot-runner:latest -c 'whoami && touch /work/probe && echo writable'`
Expected: `runner` と `writable` が出力される

- [ ] **Step 2: e2e スモーク シナリオ1**

`docs/e2e-smoke.md` のシナリオ1 (明確な S タスク → PR 作成) を実トークンで実行。
Expected: PR が作成され Issue が `aidd:done` になる

- [ ] **Step 3: A グループの実 API 確認 (fixture リポジトリ)**

2枚ラベルの自己修復 — fixture リポジトリの Issue に状態ラベルを2枚付け、遷移が両方を除去することを確認:

```bash
gh issue edit <N> -R <owner>/<fixture> --add-label aidd:running --add-label aidd:needs-info
cd <aidd-autopilot リポジトリルート>
export GH_TOKEN=<token>
bash -c 'source lib/github.sh && gh_transition <owner>/<fixture> <N> aidd:blocked'
gh issue view <N> -R <owner>/<fixture> --json labels --jq '.labels[].name'
```

Expected: `aidd:blocked` のみ (running / needs-info は消えている)

ステイル lock 奪取 — 死んだ PID の lock を作って poll が奪取することを確認:

```bash
mkdir -p ~/.aidd-autopilot/poll.lock
echo 99999999 > ~/.aidd-autopilot/poll.lock/pid
bin/aidd-autopilot poll
ls ~/.aidd-autopilot/poll.lock 2>&1
```

Expected: poll が正常実行され (`taking over stale lock` が stderr に出る)、終了後に lock は消えている

- [ ] **Step 4: 結果の記録**

`docs/e2e-smoke.md` の実行記録セクション (あれば) または開発ログに実行日と結果を1行追記して commit
