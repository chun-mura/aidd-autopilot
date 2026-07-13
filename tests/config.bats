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

@test "config_load provides container resource defaults" {
  make_config "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$AP_MEMORY" = "4g" ]
  [ "$AP_PIDS_LIMIT" = "512" ]
}

@test "config_load rejects missing github_token" {
  echo '{"repos":["o/r"],"anthropic_auth_mode":"oauth","anthropic_token":"x"}' > "$BATS_TEST_TMPDIR/config.json"
  chmod 600 "$BATS_TEST_TMPDIR/config.json"
  source "$REPO_ROOT/lib/config.sh"
  run config_load "$BATS_TEST_TMPDIR/config.json"
  [ "$status" -eq 1 ]
}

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
