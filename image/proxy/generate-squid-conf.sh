#!/bin/bash
# Emit a default-deny squid config to stdout for one egress stage.
#
# $1 is a space-separated list of lowercase hostnames. Each entry allows
# CONNECT to that name on port 443 and its subdomains (leading-dot dstdomain).
# Rules are evaluated top to bottom and the first match wins, so the order
# below is the security policy: string-level refusals first, then resolved-
# address refusals (DNS rebinding), then the allowlist, then default deny.
set -euo pipefail

domains="${1:-}"
if [ -z "$domains" ]; then
  echo "usage: generate-squid-conf.sh \"<domain> [<domain> ...]\"" >&2
  exit 1
fi

# One lowercase hostname with at least two labels and an alphabetic TLD.
# IP literals cannot match (numeric TLDs are rejected), and a value with
# whitespace, regex metacharacters or a port cannot be split into extra
# squid directives. A leading "*." is accepted and stripped.
hostname_re='^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'

allowed=()
for domain in $domains; do
  if ! [[ "$domain" =~ $hostname_re ]]; then
    echo "generate-squid-conf.sh: invalid egress domain: $domain" >&2
    exit 1
  fi
  allowed+=("${domain#\*.}")
done

# A leading-dot dstdomain entry already covers its subdomains, and squid refuses
# to start when a subdomain precedes its parent in one ACL. Keep only entries no
# other entry covers (a duplicate counts as covered, so one copy is kept).
covering=()
for domain in "${allowed[@]}"; do
  covered=false
  for kept in "${covering[@]+"${covering[@]}"}"; do
    if [[ "$domain" == "$kept" || "$domain" == *".$kept" ]]; then
      covered=true
      break
    fi
  done
  "$covered" && continue
  next=()
  for kept in "${covering[@]+"${covering[@]}"}"; do
    [[ "$kept" == *".$domain" ]] || next+=("$kept")
  done
  covering=("${next[@]+"${next[@]}"}" "$domain")
done
allowed=("${covering[@]}")

cat <<'EOF'
http_port 3128
visible_hostname aidd-egress-proxy
httpd_suppress_version_string on
pid_filename none
pinger_enable off
via off
forwarded_for delete
cache deny all
cache_mem 0 MB
cache_store_log none
digest_generation off
# Unbuffered, so every denial is on stdout before the stage's proxy is read for the run record.
buffered_logs off
cache_log stdio:/dev/stderr

acl SSL_ports port 443
acl CONNECT method CONNECT
acl manager proto cache_object
# CONNECT authority must be <hostname>:443. This rejects bracketed IPv6,
# ports other than 443 and any character that is not a hostname character.
acl connect_authority url_regex -i ^[a-z0-9.-]+:443$
# Last label all digits or 0x-hex: IPv4 in dotted, decimal, hex or octal
# form. Checked on the string, so no reverse DNS lookup is triggered.
acl ip_literal_host url_regex -i (^|\.)(0x[0-9a-f]*|[0-9]+)\.?:443$
# Resolved destinations that must never be reached through the proxy:
# loopback, private, link-local (including cloud metadata), CGNAT, reserved,
# IPv4-mapped IPv6, IPv6 ULA and link-local. Checked after name resolution,
# so a name that resolves into these ranges is refused (DNS rebinding).
acl private_dst dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8
acl private_dst dst 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16
acl private_dst dst 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4
acl private_dst dst ::/128 ::1/128 ::ffff:0:0/96 fc00::/7 fe80::/10
EOF
for d in "${allowed[@]}"; do
  printf 'acl allowed_dst dstdomain -n .%s\n' "$d"
done
cat <<'EOF'

# The access log keeps CONNECT requests only, as host:port, and never a path, query or header. For a
# plain HTTP request %ru holds the full URL, so those requests are left out of the log entirely; they
# are still refused by http_access below. The host reads TCP_DENIED lines into the run's artifacts.
logformat aidd_connect %ts.%03tu %Ss/%03>Hs %ru
access_log stdio:/dev/stdout logformat=aidd_connect CONNECT

http_access deny manager
http_access deny !CONNECT
http_access deny !SSL_ports
http_access deny !connect_authority
http_access deny ip_literal_host
http_access deny private_dst
http_access allow allowed_dst
http_access deny all
EOF
