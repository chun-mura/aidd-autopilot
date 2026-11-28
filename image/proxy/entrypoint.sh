#!/bin/bash
set -euo pipefail
# The root filesystem is read-only; /tmp is a tmpfs supplied by the caller.
# The config is generated in a command substitution so a generator failure
# aborts before squid starts. An empty config would fall back to squid's
# defaults, which is not a default-deny policy.
config="$(/opt/aidd-autopilot/generate-squid-conf.sh "${AP_EGRESS_DOMAINS:?AP_EGRESS_DOMAINS is required}")"
printf '%s\n' "$config" > /tmp/squid.conf
squid -k parse -f /tmp/squid.conf
exec squid -N -f /tmp/squid.conf
