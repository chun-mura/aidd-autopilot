load test_helper

setup() {
  setup_mock_bin
  export AP_RUNTIME=docker AP_IMAGE="img:latest" AP_MAX_USD=10
  export AP_GH_TOKEN=ghp_x AP_ANTHROPIC_MODE=oauth AP_ANTHROPIC_TOKEN=sk_x
  export AP_MEMORY=4g AP_PIDS_LIMIT=512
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

@test "container_start passes secrets by name, not value, in argv" {
  cid=$(container_start "o/r" 5 "/tmp/logs/5")
  [ "$cid" = "cid-abc" ]
  # secret name is passed for passthrough, value is NOT in argv
  grep -q -- "-e CLAUDE_CODE_OAUTH_TOKEN" "$MOCK_LOG"
  run grep -q "sk_x" "$MOCK_LOG"; [ "$status" -ne 0 ]
  grep -q -- "-e GH_TOKEN" "$MOCK_LOG"
  run grep -q "ghp_x" "$MOCK_LOG"; [ "$status" -ne 0 ]
  grep -q -- "-v /tmp/logs/5:/work/artifacts" "$MOCK_LOG"
  grep -q -- "-e AP_REPO=o/r" "$MOCK_LOG"
  grep -q -- "--security-opt no-new-privileges" "$MOCK_LOG"
  grep -q -- "--memory 4g" "$MOCK_LOG"
  grep -q -- "--pids-limit 512" "$MOCK_LOG"
}

@test "container_start uses api key env name in api_key mode" {
  export AP_ANTHROPIC_MODE=api_key
  container_start "o/r" 5 "/tmp/l" > /dev/null
  grep -q -- "-e ANTHROPIC_API_KEY" "$MOCK_LOG"
  run grep -q "sk_x" "$MOCK_LOG"; [ "$status" -ne 0 ]
}

@test "container_running reflects docker inspect" {
  container_running "cid-abc"
}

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
