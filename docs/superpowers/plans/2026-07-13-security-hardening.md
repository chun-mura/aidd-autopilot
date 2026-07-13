# セキュリティハードニング (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 2026-07-13 のセキュリティレビューで「今対応」と判定した3件 (argv シークレット露出・コンテナリソース上限/no-new-privileges・サプライチェーンのバージョン pin) を、Phase 1 の動作を壊さず適用する。

**Background:** レビューの全経緯と後日項目は `docs/superpowers/specs/2026-07-12-aidd-autopilot-design.md` の「セキュリティレビュー (2026-07-13)」節を参照。

**Tech Stack:** bash + bats-core、Docker。既存の container.bats / config.bats のモックパターンに従う。

## Global Constraints

- lib は sourced 前提で `set -euo pipefail` しない。コメント・コミットメッセージは英語
- 認証情報をイメージに焼かない不変条件を壊さない
- 既存の 42 テストを緑のまま維持する
- リソース上限・イメージ digest は config で上書き可能にし、既存の config パターン (max_wall_clock_minutes 等) に合わせる
- macOS の Docker Desktop / OrbStack で動作すること (Phase 1 環境)

---

### Task 1: シークレットを argv から環境変数パススルーに変える

**懸念 (e):** `container_start` / `container_start_fg` は `-e "GH_TOKEN=$AP_GH_TOKEN"` 形式でトークンを docker の argv に載せる。同一ホストの他ユーザーが `ps` や `docker inspect` の Args からトークンを読める。

**Files:**
- Modify: `lib/container.sh` (`container_start`)
- Modify: `bin/aidd-autopilot` (`container_start_fg`)
- Test: `tests/container.bats`

**方針:** docker run の直前で対象の環境変数 (GH_TOKEN と認証用の変数) を実際にその名前で export し、`-e VARNAME` (値なし) で渡す。docker は値なし `-e` を「呼び出し元環境から同名の変数を継承」として扱うため、トークンが argv に現れない。

- [ ] **Step 1: 失敗するテストに更新**

`tests/container.bats` の該当アサーションを、値が argv に出ないことの検証に変える:

```bash
@test "container_start passes secrets by name, not value, in argv" {
  cid=$(container_start "o/r" 5 "/tmp/logs/5")
  [ "$cid" = "cid-abc" ]
  # secret name is passed for passthrough, value is NOT in argv
  grep -q -- "-e CLAUDE_CODE_OAUTH_TOKEN" "$MOCK_LOG"
  ! grep -q "sk_x" "$MOCK_LOG"
  grep -q -- "-e GH_TOKEN" "$MOCK_LOG"
  ! grep -q "ghp_x" "$MOCK_LOG"
  grep -q -- "-v /tmp/logs/5:/work/artifacts" "$MOCK_LOG"
  grep -q -- "-e AP_REPO=o/r" "$MOCK_LOG"
}

@test "container_start uses api key env name in api_key mode" {
  export AP_ANTHROPIC_MODE=api_key
  container_start "o/r" 5 "/tmp/l" > /dev/null
  grep -q -- "-e ANTHROPIC_API_KEY" "$MOCK_LOG"
  ! grep -q "sk_x" "$MOCK_LOG"
}
```

注意: `! grep` を非最終行に置くと bats errexit で無視される。`run grep -q "sk_x" "$MOCK_LOG"; [ "$status" -ne 0 ]` の load-bearing 形式にすること (このリポジトリの既存方針)。

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/container.bats`
Expected: FAIL (現状は値付きで渡している)

- [ ] **Step 3: `container_start` を実装**

`lib/container.sh` の `container_start` を置換:

```bash
container_start() {
  local repo="$1" num="$2" log_dir="$3" auth_var
  # Export secrets under their target names so docker inherits them via a
  # value-less `-e NAME`, keeping tokens out of argv (visible via ps /
  # docker inspect .Args).
  export GH_TOKEN="$AP_GH_TOKEN"
  if [ "$AP_ANTHROPIC_MODE" = "oauth" ]; then
    export CLAUDE_CODE_OAUTH_TOKEN="$AP_ANTHROPIC_TOKEN"
    auth_var="CLAUDE_CODE_OAUTH_TOKEN"
  else
    export ANTHROPIC_API_KEY="$AP_ANTHROPIC_TOKEN"
    auth_var="ANTHROPIC_API_KEY"
  fi
  "$AP_RUNTIME" run -d \
    -e "AP_REPO=$repo" \
    -e "AP_ISSUE=$num" \
    -e "AP_MAX_USD=$AP_MAX_USD" \
    -e "AP_DRY_RUN=${AP_DRY_RUN:-0}" \
    -e GH_TOKEN \
    -e "$auth_var" \
    -v "$log_dir:/work/artifacts" \
    "$AP_IMAGE"
}
```

- [ ] **Step 4: `container_start_fg` も同じパススルー形式に揃える**

`bin/aidd-autopilot` の `container_start_fg` の `-e "GH_TOKEN=..."` と `-e "$auth_env"` を、上と同じ export + 値なし `-e` 形式に変更する (dry-run 経路。トークンは注入されるので同じ露出がある)。

- [ ] **Step 5: テスト緑を確認**

Run: `bats tests/container.bats && bats tests/`
Expected: 全緑

- [ ] **Step 6: Commit**

```bash
git add lib/container.sh bin/aidd-autopilot tests/container.bats
git commit -m "fix: pass container secrets by env-var name to keep tokens out of argv"
```

---

### Task 2: コンテナのリソース上限と no-new-privileges を付ける

**懸念 (1一部):** 素の `docker run` はリソース上限も特権昇格抑止もない。暴走エージェントが macOS の Docker VM の資源を枯渇させ全コンテナを巻き添えにする DoS が可能。`--cap-drop`/seccomp は必要権限のテストが要るため後日 (Linux 移行時) に回し、ここでは安全な部分集合だけ入れる。

**Files:**
- Modify: `lib/config.sh` (2 つの config キー追加)
- Modify: `lib/container.sh` (`container_start`)
- Test: `tests/config.bats`, `tests/container.bats`

- [ ] **Step 1: config テストを追加**

`tests/config.bats` に、新デフォルトの検証を追加:

```bash
@test "config_load provides container resource defaults" {
  make_config "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$AP_MEMORY" = "4g" ]
  [ "$AP_PIDS_LIMIT" = "512" ]
}
```

- [ ] **Step 2: 失敗を確認**

Run: `bats tests/config.bats`
Expected: FAIL (AP_MEMORY 未定義)

- [ ] **Step 3: config.sh にキーを追加**

`lib/config.sh` の AP_MAX_USD 行の直後に追加:

```bash
  AP_MEMORY=$(jq -r '.container_memory // "4g"' "$path")
  AP_PIDS_LIMIT=$(jq -r '.container_pids_limit // 512' "$path")
```

- [ ] **Step 4: container.bats にフラグ検証を追加**

`tests/container.bats` の起動テストに追記 (setup で `export AP_MEMORY=4g AP_PIDS_LIMIT=512` を足す):

```bash
  grep -q -- "--security-opt no-new-privileges" "$MOCK_LOG"
  grep -q -- "--memory 4g" "$MOCK_LOG"
  grep -q -- "--pids-limit 512" "$MOCK_LOG"
```

- [ ] **Step 5: container_start にフラグを追加**

`lib/container.sh` の `"$AP_RUNTIME" run -d \` の直後の行群に追加:

```bash
    --security-opt no-new-privileges \
    --memory "$AP_MEMORY" \
    --pids-limit "$AP_PIDS_LIMIT" \
```

- [ ] **Step 6: テスト緑を確認**

Run: `bats tests/config.bats tests/container.bats && bats tests/`
Expected: 全緑

- [ ] **Step 7: 実機で起動確認 (フラグが実 docker に受理されるか)**

Run: `AP_RUNTIME=docker docker run --rm --security-opt no-new-privileges --memory 4g --pids-limit 512 --entrypoint bash aidd-autopilot-runner:latest -c 'echo OK'`
Expected: `OK` (フラグが拒否されない)

- [ ] **Step 8: Commit**

```bash
git add lib/config.sh lib/container.sh tests/config.bats tests/container.bats
git commit -m "feat: add container resource limits and no-new-privileges"
```

---

### Task 3: サプライチェーン — イメージのバージョンを pin する

**懸念 (f):** Dockerfile が base image・claude-code・plugin marketplace を pin していない。再ビルドごとに違うバージョンが入り、上流 (npm パッケージや `chun-mura/aidd`・`obra/superpowers-marketplace`) が汚染されるとイメージに焼き込まれる。

**Files:**
- Modify: `image/Dockerfile`

**方針:** pin できるものは pin し、pin 機構がない plugin marketplace は残存リスクとして明記する。

- [ ] **Step 1: base image を digest 固定**

現在ビルド済みイメージの base digest を取得:

Run: `docker inspect --format '{{index .RepoDigests 0}}' node:22-bookworm`
(出力例 `node:22-bookworm@sha256:...`)

`image/Dockerfile:1` を `FROM node:22-bookworm@sha256:<取得した digest>` に変更。

- [ ] **Step 2: claude-code をバージョン固定**

`image/Dockerfile:13` を、現在焼き込まれているバージョンに固定:

Run (現行バージョン確認): `docker run --rm --entrypoint bash aidd-autopilot-runner:latest -c 'claude --version'`

`RUN npm install -g @anthropic-ai/claude-code@<version>` に変更。

- [ ] **Step 3: plugin の残存リスクを明記**

plugin CLI は marketplace のバージョン pin 機構を持たないため、`Dockerfile:19-24` のコメントを更新して残存リスクを記録する:

```dockerfile
# Bake in the plugins the pipeline depends on. Marketplaces are public repos;
# no credentials are used or stored at build time.
# NOTE (supply chain): the plugin CLI has no version-pinning mechanism, so
# these marketplaces are pulled at their latest HEAD each build. A compromised
# upstream repo would be baked into the image. Mitigation for Phase 2:
# vendor the plugin sources at a fixed commit. Tracked in the design spec.
```

- [ ] **Step 4: 再ビルドして検証**

Run: `scripts/build-image.sh && docker run --rm --entrypoint bash aidd-autopilot-runner:latest -c "claude --version && claude plugin list 2>/dev/null | grep -E 'aidd|superpowers'"`
Expected: 固定したバージョンが出て、両プラグインが並ぶ

- [ ] **Step 5: Commit**

```bash
git add image/Dockerfile
git commit -m "fix: pin base image and claude-code version to reduce supply-chain drift"
```

---

## 実行後

- 全 3 タスク完了後、`bats tests/` が緑であること (44 テスト前後になる想定)
- design spec の「セキュリティレビュー (2026-07-13)」節の該当行を「対応済み」に更新する
- マージ前の human gate (e2e-smoke シナリオ1) は依然必須 — 特に Task 1 でシークレットの渡し方を変えたため、コンテナ内で gh/claude が認証できることを実機で確認すること
