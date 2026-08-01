load test_helper

setup() {
  setup_mock_bin
  export AP_RUNTIME=docker AP_IMAGE="img:latest" AP_MAX_USD=10
  export AP_GH_TOKEN=ghp_x AP_ANTHROPIC_MODE=oauth AP_ANTHROPIC_TOKEN=sk_x
  export AP_MEMORY=4g AP_PIDS_LIMIT=512
  export AP_EGRESS=allowlist AP_PROXY_IMAGE="proxy:latest" AP_EGRESS_EXTRA=""
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$1" in
  run) echo "cid-abc" ;;
  inspect)
    case "$*" in
      *Config.Entrypoint*) echo '["/opt/aidd-autopilot/legacy/pipeline/driver.sh"]' ;;
      *) echo "true" ;;
    esac
    ;;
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

@test "container_start rejects the modular request entrypoint before launch" {
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
  *Config.Entrypoint*) echo '["node","/opt/aidd-autopilot/runner.js"]' ;;
  run*) echo "must-not-launch" ;;
esac
EOF
  chmod +x "$MOCK_BIN/docker"

  run container_start "o/r" 5 "/tmp/logs/5"

  [ "$status" -ne 0 ]
  [[ "$output" == *"legacy entrypoint"* ]]
  run grep -q -- "run -d .*img:latest" "$MOCK_LOG"
  [ "$status" -ne 0 ]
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

@test "container_start restricts egress to the internal network via the proxy" {
  container_start "o/r" 5 "/tmp/l" > /dev/null
  grep -q -- "--network aidd-autopilot-egress" "$MOCK_LOG"
  grep -q -- "-e HTTP_PROXY=http://aidd-autopilot-proxy:3128" "$MOCK_LOG"
  grep -q -- "-e HTTPS_PROXY=http://aidd-autopilot-proxy:3128" "$MOCK_LOG"
  # proxy sidecar started with the default allowlist and joined to the network
  grep -q -- "run -d --name aidd-autopilot-proxy" "$MOCK_LOG"
  grep -q "network connect aidd-autopilot-egress aidd-autopilot-proxy" "$MOCK_LOG"
  grep -q "AP_EGRESS_DOMAINS=" "$MOCK_LOG"
  grep -q "api.anthropic.com" "$MOCK_LOG"
  grep -q "api.github.com" "$MOCK_LOG"
  grep -q "registry.npmjs.org" "$MOCK_LOG"
}

@test "egress open mode leaves the container unrestricted" {
  export AP_EGRESS=open
  container_start "o/r" 5 "/tmp/l" > /dev/null
  run grep -q -- "--network" "$MOCK_LOG"; [ "$status" -ne 0 ]
  run grep -q -- "HTTP_PROXY" "$MOCK_LOG"; [ "$status" -ne 0 ]
  run grep -q "aidd-autopilot-proxy" "$MOCK_LOG"; [ "$status" -ne 0 ]
}

@test "config allowlist extras are appended to the proxy domains" {
  export AP_EGRESS_EXTRA="internal.example.com"
  container_start "o/r" 5 "/tmp/l" > /dev/null
  grep -q "internal.example.com" "$MOCK_LOG"
}

@test "a running proxy with matching domains is reused" {
  export AP_EGRESS_DEFAULT_DOMAINS="only.example.com"
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
    *Config.Entrypoint*) echo '["/opt/aidd-autopilot/legacy/pipeline/driver.sh"]' ;;
    run*) echo "cid-abc" ;;
  *Config.Env*) echo "AP_EGRESS_DOMAINS=only.example.com" ;;
  *State.Running*) echo "true" ;;
esac
EOF
  chmod +x "$MOCK_BIN/docker"
  container_start "o/r" 5 "/tmp/l" > /dev/null
  run grep -q "rm -f aidd-autopilot-proxy" "$MOCK_LOG"; [ "$status" -ne 0 ]
  run grep -q -- "run -d --name aidd-autopilot-proxy" "$MOCK_LOG"; [ "$status" -ne 0 ]
}

@test "the proxy is recreated when the allowlist changes" {
  export AP_EGRESS_DEFAULT_DOMAINS="new.example.com"
  cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_LOG"
case "$*" in
    *Config.Entrypoint*) echo '["/opt/aidd-autopilot/legacy/pipeline/driver.sh"]' ;;
    run*) echo "cid-abc" ;;
  *Config.Env*) echo "AP_EGRESS_DOMAINS=old.example.com" ;;
  *State.Running*) echo "true" ;;
esac
EOF
  chmod +x "$MOCK_BIN/docker"
  container_start "o/r" 5 "/tmp/l" > /dev/null
  grep -q "rm -f aidd-autopilot-proxy" "$MOCK_LOG"
  grep -q -- "run -d --name aidd-autopilot-proxy" "$MOCK_LOG"
  grep -q "new.example.com" "$MOCK_LOG"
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
