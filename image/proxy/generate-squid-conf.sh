#!/bin/bash
# Emit a default-deny squid config to stdout: CONNECT (443) and plain HTTP
# (80) are allowed only to the space-separated domains in $1; the leading
# dot makes each entry match the domain and its subdomains.
set -euo pipefail

domains="${1:-}"
if [ -z "$domains" ]; then
  echo "usage: generate-squid-conf.sh \"<domain> [<domain> ...]\"" >&2
  exit 1
fi

cat <<'EOF'
http_port 3128
pid_filename none
cache deny all
access_log stdio:/dev/stdout
acl SSL_ports port 443
acl Safe_ports port 80 443
acl CONNECT method CONNECT
EOF
for d in $domains; do
  printf 'acl allowed_dst dstdomain .%s\n' "$d"
done
cat <<'EOF'
http_access deny !Safe_ports
http_access deny CONNECT !SSL_ports
http_access allow allowed_dst
http_access deny all
EOF
