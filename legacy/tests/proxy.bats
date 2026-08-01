load test_helper

GEN="$REPO_ROOT/../image/proxy/generate-squid-conf.sh"

@test "squid conf allows listed domains including subdomains" {
  run "$GEN" "api.anthropic.com github.com"
  [ "$status" -eq 0 ]
  [[ "$output" == *"acl allowed_dst dstdomain .api.anthropic.com"* ]]
  [[ "$output" == *"acl allowed_dst dstdomain .github.com"* ]]
  [[ "$output" == *"http_access allow allowed_dst"* ]]
}

@test "squid conf denies everything else after the allow rule" {
  run "$GEN" "api.anthropic.com"
  [ "$status" -eq 0 ]
  allow_line=$(grep -n "http_access allow allowed_dst" <<< "$output" | cut -d: -f1)
  deny_line=$(grep -n "^http_access deny all" <<< "$output" | cut -d: -f1)
  [ -n "$allow_line" ] && [ -n "$deny_line" ]
  [ "$allow_line" -lt "$deny_line" ]
}

@test "squid conf limits CONNECT to port 443" {
  run "$GEN" "api.anthropic.com"
  [ "$status" -eq 0 ]
  [[ "$output" == *"http_access deny CONNECT !SSL_ports"* ]]
}

@test "squid conf generator fails without domains" {
  run "$GEN"
  [ "$status" -ne 0 ]
  run "$GEN" ""
  [ "$status" -ne 0 ]
}
